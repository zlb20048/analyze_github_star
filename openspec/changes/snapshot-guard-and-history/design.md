# Design

## Context

- 运行时是 Cloudflare Workers（`nodejs_compat`）+ D1；本地开发走 `initOpenNextCloudflareForDev()` 的 miniflare，单测走 `createSqliteDriver(':memory:')`。
- 数据库四张表：`repos`、`snapshots`、`ranks`、`http_cache`。`ranks` 主键 `(date, window, full_name)`，已按天按窗口存了名次；`snapshots` 存当日 star/fork/issue。
- 上游请求统一走 `src/lib/github/client.ts`：并发上限 4、软超时 12s + 硬超时兜底、队列等待 20s。任何新请求必须复用这套保护。
- 详情补全已有实现：`search.ts` 的 `fetchRepoDetail(fullName)`（30 分钟缓存、404 抛 `RepoNotFoundError`），`service.ts` 的 `needsDetailEnrichment(repo)` 判定条件。
- Cron 由 `worker.ts` 的 `scheduled()` 触发，通过内部 HTTP 请求调用 `/api/snapshot`，因此可以携带 Secret。

## Goals / Non-Goals

**Goals:**

- 让写入接口在没有凭证时不可被利用，同时不破坏 Cron、脚本与本地开发。
- 把「点开才补全」变成「每日快照顺带补全」，让图表数据完整度随时间自动收敛。
- 用已落库的 `ranks`/`snapshots` 提供历史榜单，零迁移、零额外采集。

**Non-Goals:**

- 不改变实时榜单的候选池（那是下一个 change 的事）。
- 不做历史日期之间的增量对比（历史视图 `delta` 恒为 null）。
- 不做历史数据回填（无法从 GitHub 获取过去某日的 star 数）。
- 不引入用户体系、权限模型；密钥是单一共享 Secret。

## Decisions

### 1. 鉴权用共享 Secret，而不是签名 URL 或 Cloudflare Access

三种可选路径：Cloudflare Access（需要配置 Zero Trust，且会拦住 Cron 内部调用）、签名 URL（需要额外的签发与过期逻辑）、共享 Secret（Cron 与脚本天然可携带）。

选择共享 Secret：`SNAPSHOT_TOKEN` 从环境变量读取，支持 `Authorization: Bearer` 与 `x-snapshot-token` 两种头。校验使用**常量时间比较**，避免按字节短路带来的时序侧信道。

顺序上保持「同源校验 → 鉴权」，因为同源校验针对浏览器跨站场景，语义独立；先拒绝跨站请求可以避免向跨站调用方泄漏「密钥是否正确」。

**未配置时的行为**是刻意选择的：本地开发没有 Secret 基础设施，若强制要求会让 `npm run snapshot` 与本地 Cron 全部失效。放行 + 警告让本地体验不变，而线上部署文档与 `wrangler.jsonc` 注释会明确要求配置。

### 2. 补全放在快照写完之后，而不是写之前

补全会修改 `repos` 行。如果在写快照前补全，一旦补全慢（每条 0.5~2s），整次快照的写入时点被拖后，Cron 的日界（UTC 02:17）可能跨日，导致 `date` 落在错误的一天。

因此顺序是：计算增量 → 写 repos/snapshots/ranks → 补全元数据 → 回写 repos。补全只影响元数据，不影响已写入的快照数值与名次。

单次上限取 60：三个窗口去重后，Trending 占位仓库通常 25~40 条，60 的阈值既能一次补齐，又能在极端情况下限制在 60 × 约 1s / 并发 4 ≈ 15s 内完成，不会拖垮 Worker 的 CPU/Wall 时间。超出的留到下一次快照，天然形成增量收敛。

补全失败只 `console.error`：快照的核心语义是「当天的 star 数落库」，元数据缺失是质量问题而不是失败，不能因为它把已经写入的数据标成失败。

### 3. 历史榜单查询复用 `ranks` + `snapshots` 的 join，不新建表

`ranks` 已存 `(date, window, full_name, rank)`，`snapshots` 已存 `(full_name, date, stars, forks, issues)`。历史查询只需要：

```sql
SELECT r.full_name, r.rank, s.stars, s.forks, s.issues
FROM ranks r JOIN snapshots s
  ON s.full_name = r.full_name AND s.date = r.date
WHERE r.date = ? AND r.window = ?
ORDER BY r.rank ASC
LIMIT ?
```

仓库描述、语言、topics 从 `repos` 表补齐（`repos` 是「当前值」，不是历史值——**这是一个已知的时间错配**：历史榜单的语言/topics 反映的是今天的数据）。这是刻意接受的折中：为历史元数据单独建表会让存储翻几倍，而语言几乎不变。

筛选（language/topic/keyword）在 SQL 之后的内存里按 `repos` 当前值过滤——与实时口径一致，且保证分页前的 `total` 可算。

### 4. 历史模式下 `delta` 恒为 null、`deltaSource` 恒为 `insufficient`

历史快照只有当天一个点，没有「窗口内起止两点」，任何增量都只能是编造。把 `delta` 置 null 会让现有前端（增量列为 `—`、条形图空态）自动降级，不需要为历史视图另写一套渲染。

榜单排序在历史模式下退化为「按当日 star 降序」，与实时 `star-delta` 维度的语义差异由 `historical` 字段与界面标识表达。

### 5. `date` 参数放在现有 `/api/rankings` 上，而不是新开 `/api/history/rankings`

前端已有 URL 状态机（`DashboardView` 的 `paramsRef` / `updateParams`）在管理 `window/dimension/筛选`。把 `date` 作为同一组查询参数，URL 同步、筛选联动、缓存键推导全部复用现有机制；新开端点意味着前端要维护两套请求路径与两套状态合并逻辑。

代价是 `/api/rankings` 的分支变多。控制方式是把「实时」与「历史」收敛成两个 service 函数（`getDashboardData` / `getHistoricalDashboardData`），route 只负责按参数分派。

### 6. 边缘缓存对历史查询使用更长的 TTL

历史数据不会再变，30 秒 TTL 会让每个用户都穿透到 D1。历史响应使用 300 秒、缓存键包含 `date`。实时查询保持 30 秒。

### 7. 日期列表只取 `ranks` 中存在的日期

`snapshots` 与 `ranks` 都是按窗口写入的，但用户切换窗口时若某窗口当天没跑，会出现「有日期但查不到该窗口」的情况。列表以「至少有一条 ranks 记录」为准，且前端在 404 时退回实时并在 toast 中说明。

## Risks / Trade-offs

- **BREAKING**：配置了 `SNAPSHOT_TOKEN` 的部署，外部脚本必须补头。仓库内的 `scripts/snapshot.ts` 与 `worker.ts` 同步改造，并在 README/部署文档中写明。
- 补全增加每日约 60 次 REST 请求。若 GitHub 配额已接近上限（令牌 5000/h），这批请求会挤占榜单采集。缓解：补全在快照写入之后执行，即使失败也不影响榜单；且 `fetchRepoDetail` 有 30 分钟缓存，同一天多次触发不会重复请求。
- 历史视图的 `repos` 元数据是「当前值」，历史榜单里的语言/topics 可能与当天实际不同。已在界面用「历史快照 · <日期>」明确口径，且不在历史视图展示增量，降低误导。
- 常量时间比较只能缓解时序侧信道，不能防住暴力猜测。密钥长度与随机性由部署者保证，文档中要求使用 `openssl rand -hex 32` 生成的 64 字符十六进制串。
- 历史日期选择最多 90 天，超出部分不展示；更早的数据仍可通过直接传 `date` 访问（不做硬限制）。
