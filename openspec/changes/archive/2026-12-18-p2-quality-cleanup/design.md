# Design

## Context

本次 change 处理审批只读评审的 P2-1 ~ P2-17 与 P1 评审遗留观察。部分项在 P1 变更中已经落地，本次先逐项核对现状，再决定「已覆盖 / 本次修复 / 仅文档 / 留待 owner」：

| 编号 | 现状核对 | 结论 |
| --- | --- | --- |
| P2-1 | 六个 API route 的 500/503 均直接拼接 `detail` | 本次修复：共享错误响应 helper |
| P2-2 | `/api/repos` 正则允许 `.`/`..`；`fetchRepoDetail` 直接拼接 fullName | 本次修复：共享校验 + 分段编码 |
| P2-3 | `withEdgeCache` 用 `void cache.put(...)` 不等待 | 本次修复：默认 await，支持 waitUntil 注入 |
| P2-4 | partial 分支直接覆盖 `description`/`language` | 本次修复：`COALESCE(NULLIF(...))` |
| P2-5 | `replaceDeltaRanks` 跨 50 条 batch 非原子，无失败日志 | 本次修复：日志 + 文档化失败窗口/重试收敛 + 测试 |
| P2-6 | `pruneUniverseSnapshots(fullNames, days)` 只看当日名单 | 本次修复：新增 `universe_members` 历史成员表并保护当日 ranked 快照 |
| P2-7 | P1 已澄清历史 `star-delta` 按当日 star 降序，spec/实现/文档一致 | 已覆盖，不改实现语义 |
| P2-8 | 同日去重返回全零摘要；三窗口全失败仍 `ok=true` 并写标记 | 本次修复：保存上次摘要 + 全失败不写标记 |
| P2-9 | ingestion/rankings spec 字段与行为漂移；CLAUDE 硬编码测试数 | 本次修复：同步 specs 与 CLAUDE/README |
| P2-10 | 归档 universe tasks 的 `universeCount` 透出、`chunkValues ≤500` 等与实现不符 | 本次修复：归档 tasks 补注勘误 |
| P2-11 | 仓库已提交专用 `database_id`，部署文档仍按占位符描述 | 仅文档更新 + 标注待 owner 定夺；不改 `wrangler.jsonc` 的 id |
| P2-12 | 语言目录缓存 key 仅 `TimeWindow`，请求不带 date/筛选 | 本次修复：上下文 key + 带参数请求 |
| P2-13 | AggregateTable 正负增量统一 `text-success` | 本次修复：按正/负/零选色 |
| P2-14 | 缺 history/repos/snapshot-dates route 测试、worker/script 测试；部分已补 | 本次修复：补剩余缺口 |
| P2-15 | P1-6 已实现 256 条 LRU、读取/写入清理过期条目 | 已覆盖，无需改代码 |
| P2-16 | P1-7 已区分 `skipped`/`budgetExhausted` 并逐条 warn | 补充完成摘要日志与重试/失败记录说明 |
| P2-17 | P1-8 已引入 `rankDeltaAvailable` 并前端隐藏不适用列 | 已覆盖，核对无隐式残留 |
| 遗留 a | 生产判定只看 `NEXTJS_ENV` | 本次修复：兼看 `NODE_ENV`，两者均缺省按生产 |
| 遗留 b | `isLocalRequestHost` 对 `[::1]evil`、`localhost:evil` 过宽 | 本次修复：严格解析 hostname/port |
| 遗留 c | `/api/repos` 未限流 | 本次修复：复用 `enforceRateLimit` |
| 遗留 d | 8 秒预算只包 `fetchRepoDetail` | 评估后保留：见下方决策 8 |
| 遗留 e | 20ms 预算用例受并行负载抖动 | 本次修复：改用 fake timers 确定性断言 |

## Goals / Non-Goals

**Goals:**

- 生产错误响应不泄漏内部异常信息，同时保留可关联日志的 `requestId`，开发排查可用显式环境变量回显。
- 仓库全名校验、路径编码、上游 URL 构造在所有入口一致。
- 追踪池刷新在失败后可重试、同日去重摘要可解释、历史成员快照清理不留孤儿。
- 规格、归档任务、README/CLAUDE/部署文档与实现一致；测试覆盖主要缺口且无时间抖动。

**Non-Goals:**

- 不修改历史 `star-delta` 的排序语义（P2-7 仅核对一致性）。
- 不改 `wrangler.jsonc` 的 `database_id`（P2-11 待 owner 最终定夺）。
- 不改 `withCache` 已由 P1-6 覆盖的过期清理实现。
- 不引入新依赖、不引入 D1 事务以外的协调机制。

## Decisions

### 1. API 错误响应脱敏（P2-1）

新增 `src/lib/api-errors.ts`：

- `shouldExposeErrorDetail(env)`：仅当 `isProductionRuntime(env)` 为 false（显式 `development`/`test`）且 `env.EXPOSE_ERROR_DETAIL === '1'` 时返回 true；生产即使误设该变量也不回显。`isProductionRuntime` 来自 `src/lib/runtime-env.ts`，与 `isSnapshotAuthorized` 共用，覆盖只配置 `NEXTJS_ENV=production`、`NODE_ENV` 未注入的场景。
- `createInternalErrorResponse({ tag, message, error, status, extra, env })`：生成 `requestId`（优先 `crypto.randomUUID()`，缺失时用时间戳 + 随机数兜底），`console.error` 输出 `[tag] requestId=... <原始错误>`；响应体在原有 `{ error }` 上增加 `requestId`（以及 `extra`，如 health 的 `ok:false`），仅在显式开发开关下追加 `detail`。
- 保留既有 400/401/403/404/429 与 `/api/snapshot` 503（`SnapshotUnavailableError` 本来只返回公开的 `sources`）结构不变。`detail` 仍是可选字段，`scripts/snapshot.ts` 等消费方向后兼容。

### 2. 仓库全名校验与编码（P2-2）

新增 `src/lib/repo-name.ts`：

- 两段 `owner/name`；`owner` 按 GitHub 用户名规则收紧：长度 ≤ 39，只允许 `[A-Za-z0-9-]` 且首尾必须是 ASCII 字母或数字（拒绝 `-owner`、`owner_`、`.owner` 等）；`name` 长度 ≤ 100，允许 `[A-Za-z0-9_.-]+`（接受 `github/.github`、`owner/repo-`、`owner/-repo` 等 GitHub 合法仓库名），但显式拒绝恰好为 `.` 或 `..` 的路径段。
- 提供 `parseRepoFullName(fullName)`（失败返回 null）、`isValidRepoFullName(fullName)`、`encodeRepoFullNamePath(fullName)`（`encodeURIComponent(owner)/encodeURIComponent(name)`）。
- `/api/repos/[...slug]` 用 `isValidRepoFullName` 校验 `slug.join('/')`，`/api/history` 的 `fullName` 也复用同一规则以拒绝 `./..`。
- `fetchRepoDetail` 在进入缓存与上游前先校验并逐段编码；非法全名抛 `InvalidRepoFullNameError`（不写入缓存、不发请求）。

### 3. 边缘缓存写入完成（P2-3）

`withEdgeCache(request, ttlSeconds, handler, cache?, waitUntil?)`：

- 增加可选第 5 参数 `waitUntil?: (task: Promise<unknown>) => void`。存在时把 `cache.put` 交给 `waitUntil`（Workers 的 ctx.waitUntil 语义）；不存在时 `await` 写入，保证响应结束时写入完成。
- 写入失败统一 `console.warn('[edge-cache] 写入缓存失败（url=...）：', error)`，不影响返回的 200 响应。

### 4. partial 写入保护（P2-4）

`buildConflictClause(true)` 中：

```sql
description = COALESCE(NULLIF(excluded.description, ''), repos.description),
language = COALESCE(NULLIF(excluded.language, ''), repos.language),
```

Trending 解析出的 `null`（D1 驱动会规范成 null）或空串都不再覆盖库内已有真实值；非空新值照常覆盖。与现有 partial 语义一致：可确定的真实值仍更新。

### 5. replaceDeltaRanks 失败窗口（P2-5）

评估后保留 50 条/批的 `runBatched` 分块（201 条语句单批会突破项目自设的 D1 单次调用配额，临时表切换也需多条 DDL/DML 且不能提供真正原子切换）：

- 捕获异常时 `console.error` 输出 `date/window/rows` 与原始错误并重新抛出，由 `refreshUniverse` 计入失败窗口。
- 注释明确失败窗口：删除与前面批次已生效，该 `(date, window)` 可能缺失或只含部分新行；同一 `(date, window)` 重跑先删后写，重试完整覆盖即可收敛。
- `refreshUniverse` 在**任一窗口**预计算或 `replaceDeltaRanks` 失败时都不写刷新标记、不执行清理：部分失败仍返回 `ok:true` 并附 `failedWindows`，三窗口全失败返回 `ok:false`；同日后续触发重新抓取并完整覆盖，全部成功后才写标记与摘要。

### 6. 追踪池历史成员清理（P2-6）

新增表：

```sql
CREATE TABLE IF NOT EXISTS universe_members (
  full_name      TEXT PRIMARY KEY,
  last_seen_date TEXT NOT NULL
);
```

- `recordUniverseMembers(date, fullNames)` 在刷新写入快照时 upsert 成员及最近出现日期。
- `pruneUniverseSnapshots(retentionDays)` 改为按表清理：删除 `date < cutoff` 且 `full_name IN (SELECT full_name FROM universe_members)` 且**不存在同日 `ranks` 名次** 的 `snapshots` 行；最后删除 `last_seen_date < cutoff` 的成员记录。这样掉出当前名单的历史成员也会被清理，而任何被写过名次的候选池/榜单快照不受影响。
- `refreshUniverse` 先 `recordUniverseMembers`，后 `pruneUniverseSnapshots(UNIVERSE_SNAPSHOT_RETENTION_DAYS)`。

### 7. 追踪池刷新摘要与全失败重试（P2-8）

- 刷新标记 payload 从 `{ date }` 扩展为 `{ date, result?: { ok, requested, fetched, pages, deltaRanks } }`，旧标记无 `result` 仍兼容读取。
- `UniverseResult` 增加可选 `deduped?: boolean`。同日去重时：有上次摘要则原样返回（`deduped: true`）；旧标记无摘要时返回带 `deduped: true` 的零计数摘要，明确表达「跳过」而非「没抓到」。
- 三个窗口预计算逐窗口 try/catch；记录失败窗口列表 `failedWindows`。若 3 个窗口全部失败：记录错误日志，返回 `{ ok:false, ..., deltaRanks:0, error:'所有窗口增量预计算失败' }`，且不执行清理与 `markUniverseRefreshed`，允许同日后续触发重试（快照 upsert 幂等）。部分窗口失败仍保持 `ok:true`（既有降级语义），但同样不写刷新标记、不执行清理，并在返回摘要中带 `failedWindows`，让同日重试补齐残缺榜单。

### 8. 补全预算只包 fetchRepoDetail（遗留 d）

评估后保留现状并在代码注释/文档说明：

- `upsertRepos` 是对 D1 的单行本地写入，不产生外部网络等待；把它拼进 `Promise.race` 可能在写入成功后被剩余预算判为 `failed`，造成统计失真。
- 不向 `fetchRepoDetail` 透传 `AbortSignal`：项目已知 `EnvHttpProxyAgent` 对 `AbortSignal` 支持不完整（见 `src/lib/github/client.ts`），底层请求已有独立硬超时；`Promise.race` 保证补全主流程不被挂起请求拖住，且 race 会处理底层后续 rejection。

### 9. 生产判定与 Host 严格解析（遗留 a/b）

- `isProductionRuntime(env)` 抽到共享模块 `src/lib/runtime-env.ts`，鉴权与 `api-errors` 共用：`env.NEXTJS_ENV === 'production' || env.NODE_ENV === 'production'` 即生产；两者都未设置或为空串时按生产处理（fail-closed）；已设置的非空值必须全部是显式 `development`/`test` 才视为非生产，未知值（如 `staging`）同样按生产处理。
- `isLocalRequestHost` 严格解析 Host：拒绝空白/路径/用户信息/反斜杠等字符；IPv6 仅接受 `^\[...\](?::port)?$`；主机名逐 label 校验合法 DNS 形式（无空 label、无首尾连字符、长度 ≤63）；端口必须是 1-65535 的纯数字且不能有尾部垃圾。仅 `localhost`、`*.localhost`、`127.0.0.1`、`::1` 视为本地。

### 10. `/api/repos` 限流（遗留 c）

路由入口在路径校验与 service 调用之前调用 `enforceRateLimit(request.headers, 'repos')`；超限 429 + `Retry-After`，不读库、不触上游。`enforceRateLimit` 接受路由 `scope` 并以其为计数 key 前缀（`scope:ip`），`/api/rankings` 使用 `rankings`、`/api/repos` 使用 `repos`，两个接口的额度互不挤占；有界计数表按 `scope:ip` 条目数计算容量（当前部署无独立限流基础设施，per-isolate 取舍不变）。

### 11. 语言候选目录上下文（P2-12）

新增纯函数 `src/components/dashboard/language-catalog.ts`：

- `buildLanguageCatalogKey({ window, dimension, date, topic, keyword })`：JSON/分隔稳定的上下文 key（至少含 `window` 与 `date`，并含 `dimension` 与 `topic`/`keyword` 筛选上下文；`dimension` 缺省等价于 `star-delta`）。
- `buildLanguageCatalogSearch(...)`：生成不含 `language`、但包含 `window`、`dimension`（未指定时不附加，交由服务端默认）、`date`、`topic`、`keyword` 的请求查询串。

`DashboardView` 的缓存 Map/待请求 Set 改为按该 key 索引；主请求成功且未带 `language` 时把结果缓存到该请求对应上下文 key（用 ref 记录当前数据所属 key，避免旧响应污染新上下文）；带 `language` 时按当前上下文 key 补拉目录，历史日期、维度与筛选切换不会复用旧目录。

### 12. 聚合表配色（P2-13）

新增 `src/components/dashboard/delta-tone.ts` 的 `deltaToneClass(delta)`：`>0` → `text-success`，`<0` → `text-danger`，`0` → `text-faint`，与 `RankDeltaBadge` 的语义一致；`AggregateTable` 桌面表格与移动卡片统一使用。

### 13. 测试缺口与确定性预算用例（P2-14 / 遗留 e）

- 新增 API route 测试：`history`、`repos`、`snapshot-dates`；扩展 `rankings`、`snapshot`、`health`（错误脱敏、404/400 映射）。
- 抽取 `src/lib/cron/scheduled.ts` 的 `runScheduledSnapshots({ fetchSnapshot, env, scheduledTime, log, error })`，`worker.ts` 委托调用；测试串行窗口、daily `universe=1`、最后窗口 `prune=1`、Bearer 附加、单窗口失败继续。
- `scripts/snapshot.ts` 导出 `parseWindows`/`parseBaseUrl`/`hasFlag`/`shootSnapshot` 并仅在作为主模块时执行 `main`；测试参数解析、非法窗口、尾部斜杠、非 JSON、错误体、鉴权头与超时中止。
- 原 20ms 预算用例改用 `vi.useFakeTimers()` + `advanceTimersByTimeAsync`，消除并行负载下的抖动。
- 历史 `new-repos` 用例 P1 已存在，核对后保留并在 change 说明中标注已覆盖。

### 14. 部署文档与 wrangler（P2-11）

仓库当前 `wrangler.jsonc` 已绑定专用 D1 id；本次不改 id。部署文档与注释说明：仓库已绑定原作者的专用库，新账号/新环境必须创建自己的 D1 并替换 `database_id`，同时更新常见问题中「占位 UUID」的描述。是否将 id 改为占位符由 owner 最终定夺，记录在 Open Questions。

## 评审修正（item 43）

评审指出四处需收口的问题，均已按「最小正确改动 + 单测 + 规格同步」处理：

1. **仓库名校验误杀**：原 `SEGMENT_PATTERN` 要求每段首尾字母数字，导致 `github/.github` 等 GitHub 合法仓库名被拒。现 `owner` 按 GitHub 用户名规则收紧，`name` 放宽为 `^[A-Za-z0-9_.-]+$` 并显式拒绝 `.`/`..`（见决策 2）。
2. **部分窗口失败仍写刷新标记**：原实现只在三窗口全失败时不写标记，1~2 个窗口 `replaceDeltaRanks` 中途失败会留下残缺榜单且被同日去重跳过。现任一窗口失败都不写刷新标记、不清理，部分失败返回 `ok:true` + `failedWindows`，同日重试完整覆盖（见决策 5、7）。
3. **错误 detail 生产判定与鉴权不一致**：`shouldExposeErrorDetail` 原只看 `NODE_ENV`，Worker 只配 `NEXTJS_ENV=production` 时可能误回显；鉴权对空串/未知值也过宽。现抽出共享 `isProductionRuntime`，两边共用同一 fail-closed 口径（见决策 1、9）。
4. **CLAUDE API 契约残留旧 detail**：`/api/snapshot-dates`、`/api/snapshot`、`/api/health` 失败响应描述改为 `{error, requestId}`，并核对 README/docs/`types.ts` 无残留（见文档修改）。

非阻断观察两项一并处理：限流计数 key 加路由 `scope` 前缀隔离 `/api/rankings` 与 `/api/repos` 计数桶（见决策 10）；语言目录上下文与补拉请求加入 `dimension`，避免 `new-repos` 维度下取到 `star-delta` 语言目录（见决策 11）。

## Open Questions

- P2-11：`wrangler.jsonc` 的 `database_id` 当前保留真实专用库 id，待 owner 决定是继续绑定（仓库自用）还是改为占位符（模板化分发）。
- P2-7：历史 `star-delta` 名次语义维持「按当日 star 降序」，后续若 product 需要历史增量口径需另开 change 增加基准快照。

## Risks / Trade-offs

- 生产 500/503 不再返回 `detail`，依赖该字段排查的脚本需改看服务端日志的 `requestId`；开发/受控环境可设 `EXPOSE_ERROR_DETAIL=1`（且运行时为显式 `development`/`test`）恢复。
- `universe_members` 为新增表，`CREATE TABLE IF NOT EXISTS` 自举无需迁移；已有数据库首次访问会自动建表。从未被记录为成员的旧快照不会被清理，这与既有数据一致，后续刷新会逐步补齐成员记录。
- `/api/rankings` 与 `/api/repos` 各自拥有独立 scope 计数桶，不再互相挤占额度；计数表容量按 `scope:ip` 条目数计算，多实例下仍按实例数近似放大。
- 任一窗口预计算/写入失败时追踪池快照已写入但标记未写，下一次同日触发会重抓 Search；这是为了保证增量榜最终一致，配额成本仅在故障日发生。
