# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目概览

GitHub Pulse 是一个 GitHub 仓库热度仪表盘：抓取 GitHub Trending 页面与 Search API，按今日/本周/本月/全部展示 star 增量、语言与 topic 分布、Star 区间、仓库年龄，并把每次采集写入快照，用于逐步积累精确的增量历史。单用户、无鉴权。

部署形态是 **Cloudflare Workers + D1**（`@opennextjs/cloudflare`），代码只走 D1 一条路径：本地 `npm run dev` 通过 miniflare 提供本地 D1（数据文件在 `.wrangler/`），线上是真实 D1；`better-sqlite3` 仅作为单测驱动的实现保留在 devDependencies 里。

## 常用命令

```bash
npm run dev          # 开发服务器（默认 3000，可用 -- -p 3939 换端口），自带本地 D1
npm run preview      # opennextjs-cloudflare build + wrangler dev（真实 Worker 运行时 + 本地 D1）
npm run deploy       # 构建并部署到 Cloudflare（需先 wrangler login 并填好 database_id）
npm run build        # 仅 Next 生产构建（Node 侧检查用，不产出 Worker 包）
npm test             # vitest 全量（lib 层 + 前端纯函数 + 组件/API 路由 + Cron 编排/脚本参数单测，mock 上游/DB，不碰网络）
npm run test:e2e     # Playwright 冒烟（覆盖历史快照视图、历史 all 深链与追踪池提示等；需本地 dev server 或 E2E_BASE_URL）
npx tsc --noEmit -p .  # 类型检查（提交前必跑）
npm run snapshot     # 通过 HTTP 触发 /api/snapshot，默认 daily/weekly/monthly
npm run snapshot -- --window=weekly   # 只跑单个窗口
npm run snapshot -- --url=https://<worker>.workers.dev   # 打远程部署（线上必须带令牌，见下）
SNAPSHOT_TOKEN=xxx npm run snapshot -- --url=https://<worker>.workers.dev   # 线上触发方式
```

单个测试文件 / 单个用例：

```bash
npx vitest run src/lib/rankings/compute.test.ts
npx vitest run src/lib/rankings/compute.test.ts -t "快照覆盖窗口"
```

端到端测试（`e2e/dashboard.spec.ts`，Playwright + 系统 Chrome，不下载浏览器）：

```bash
npm run test:e2e                                        # 复用/拉起本地 3000
E2E_BASE_URL=https://<worker>.workers.dev npm run test:e2e   # 直接打线上
```

**Next 16 不允许同一目录并行跑两个 dev server**，所以 e2e 固定用 3000 端口：
已有 dev server 就复用（`reuseExistingServer`），没有才由 Playwright 启动。
断言只覆盖结构性事实（有行、URL 同步、抽屉可开），不断言具体仓库名或数字——
数据每天都在变，断言内容会让测试天天红。

OpenSpec（变更管理与规格，`openspec/specs/` 是已归档的能力规格，`openspec/changes/<change>/` 是进行中的变更）：

```bash
openspec validate <change> --strict
openspec archive <change> --yes   # 归档前必须通过 tsc / test / build
```

## 数据流（理解代码的关键路径）

```
GitHub Trending HTML ──cheerio──► src/lib/github/trending.ts ─┐
                                                              ├─► withCache（内存 + D1 http_cache）
GitHub Search API ──────────────► src/lib/github/search.ts ───┘
        └─ 每日追踪池（top 1000）► src/lib/rankings/universe.ts ─► snapshots + delta_ranks
                                                              │
                          src/lib/rankings/service.ts ◄───────┘
                          ├─ 合并候选池 → getSnapshotHistory → computeDelta
                          ├─ matchesFilters → 交给 build-ranking（纯函数）
                          ├─ 带 date 时改走 getHistoricalDashboardData（读 ranks + snapshots）
                          └─ 写 repos / snapshots / ranks（快照时，随后补全缺失元数据）
                                                              │
                    src/app/api/{rankings,repos,history,snapshot,snapshot-dates,health}
                                                              │
             src/components/dashboard/DashboardView.tsx（客户端 URL 状态机）
                                                              │
      src/components/charts/*（纯 props 展示，内部不发请求）
```

榜单口径单独收在 `src/lib/rankings/build-ranking.ts`（纯函数，无 IO）：`buildRanking({window, dimension, limit, filtered, hasAnyFilter, previousRanks, anchorDate})` 一次产出 `items/total/newRepos/languages/topics/owners/totals/deltaSources/deltaSource/rankDeltaAvailable`。`service.ts` 只负责查数据（候选池、历史名次、覆盖率），排名规则一律不在 IO 层——改排序、改正名次变化、改聚合基数时改这一个文件，`build-ranking.test.ts` 是它的回归网；`needsRankDelta()` 同时供 service 判断「要不要多打一次历史名次查询」。`anchorDate` 用于 `new-repos` 的窗口下界（`shiftDate(anchorDate, -days)`）：实时传 `todayUtc()`，历史传所选 `date`。

### 增量口径（最容易被改坏的规则）

`src/lib/rankings/compute.ts` 的 `computeDelta` 三档优先级：

1. **snapshot**：本地快照覆盖整个窗口才算数——`history.length >= 2` 且最早快照日期 `<= daysAgo(days-1)`。只有 1~2 天的数据不能冒充「本周增量」。
2. **trending**：Trending 页面自带的官方增量（today / this week / this month）。
3. **insufficient**：两者都没有，或 Trending 解析失败。UI 必须显示 `—`，**不能显示 0**，也不得参与 `delta` 排序。

`TrendingEntry.delta` 与 `RankedRepo.delta` 的类型是 `number | null`：`null` 表示「没有数据」，`0` 是合法的真实增量，两者绝不能混用（`parseTrendingHtml` 解析失败时必须保留 `null`，不能 `?? 0`）。

`all` 窗口没有增量概念，恒为 `insufficient`，按当前 star 排序。

候选池由三条来源合并：**Trending 页**、**窗口内新建的 Search 结果**、**追踪池增量榜**。追踪池由 `src/lib/rankings/universe.ts` 每日刷新——Search 按总 star 取前 1000 仓 upsert 元数据并按当天日期写 `snapshots`，再用「窗口内最早快照 → 今天」的差值算出 daily/weekly/monthly 各前 200 名，写入 `delta_ranks(date, window, full_name, delta, stars)`。请求路径在 `loadRepoPool` 里读**最近一次且不早于昨天**的增量榜，只补候选池里没有的仓库（已有 Trending 条目的实时增量更准，不覆盖），这些条目的 `deltaSource` 为 `snapshot`。增量榜过期就不合并，退回原池子。`all` 窗口不参与合并（该窗口本来就按总 star 排序）。

`rankDelta`（排名升降）来自 `ranks` 表的上一周期同日期记录，正数表示排名上升；只有连续多日跑快照后才会出现非空值；**筛选（language/topic/keyword）生效时恒为 `null`**——筛选后 items 下标与未筛选的全局 `ranks` 表口径不可比，不能强行计算。响应里的必填 `rankDeltaAvailable` 显式区分 `null` 语义：仅当实时、非 all、star-delta、无筛选且读取了历史名次时为 `true`（此时 `null` 才表示「新上榜」）；否则为 `false`（表示「不适用」）。前端 `shouldShowRankDelta` 据此并在筛选/历史态隐藏「名次变化」列，绝不把不适用的 `null` 渲染成「新上榜」。

快照写 `ranks` 名次必须与实时榜单口径一致：`runSnapshot` 与 `getDashboardData` 共用 `rankPoolRepos`（读取窗口内已有快照 → `computeDelta`，追踪池条目用预计算增量）后再调用同一个 `sortRanked`；快照路径额外通过 `includeCurrentSnapshot` 把候选池当前值作为「今天」的快照点合并进历史（历史已有同日点则替换），使写前计算等价于写入后实时读取 `[昨天, 今天]`（daily 仅有昨天一个点时也不会回退 Trending），但本次写入仍不作为未来日期的基准。带 `universe=1` 时**先**刷新追踪池（覆盖当天 `delta_ranks`）再构建候选池、计算并写入 `ranks`（在途普通快照被带 universe 请求复用时，补刷新后用原候选池重新合并最新增量榜并重算覆盖当日 `ranks`），保证快照与实时读取同一版增量榜。`recordSnapshots` 在同一批语句里先 `DELETE` 同日同窗口的旧 `ranks` 行再插入本次行（空榜单也删除），候选池缩小不会残留旧名次；`snapshots` 是跨窗口共享的历史事实，**不随重跑删除**，只按主键 upsert。注意单次最多 201 条语句按 50 条分块，跨 batch 非原子：中途失败会留下部分当日名次与部分 `snapshots`，重跑同日幂等收敛。

### 历史快照视图（`/api/rankings?date=YYYY-MM-DD`）

带 `date` 时走 `getHistoricalDashboardData`，与实时查询共享 `matchesFilters` / `buildRanking`，但数据来源完全不同：

- 名次与 star/fork/issue 全部来自 `getRankedSnapshotForDate(window, date)`——`ranks r JOIN snapshots s ON s.full_name = r.full_name AND s.date = r.date`，按当日 `rank` 升序。**不要用 `repos` 表的当前值**，否则历史榜单会显示今天的数字。
- 描述/语言/topics/createdAt 仍取 `repos` 表**当前值**（接受时间错配：为历史元数据单独建表会让存储成倍增长）。
- 只有一天的数据点 ⇒ `delta` 恒 `null`、`deltaSource` 恒 `insufficient`、`rankDelta` 恒 `null`、`rankDeltaAvailable` 恒 `false`；`sortRanked` 会自动退回 star 降序 + fullName 升序，不需要额外排序。`new-repos` 维度的「窗口内新建」以所选 `date` 为锚点（`buildRanking` 的 `anchorDate`），不是今天。
- 响应带 `historical: true` 与 `snapshotDate`；实时路径显式返回 `historical: false`、`snapshotDate: null`（两个字段在 `DashboardData` 里都是**必填**）。
- 日期校验（`normaliseSnapshotDate`）：形状 `YYYY-MM-DD`、真实日历日（`2026-02-31` 用「解析后回写比对」识别）、不晚于今天（UTC）→ 否则 400；日期合法但无快照 → `SnapshotDateNotFoundError` → 404。前端遇到 404 会 toast 提示并自动移除 `date` 回到实时，**不能停在错误态**。
- 历史视图不支持 `all` 窗口（Cron/快照脚本只采集 daily/weekly/monthly，`ranks` 没有 all 记录）：`getHistoricalDashboardData` 对 `window=all` 抛 `HistoricalAllWindowUnsupportedError`（文案「历史快照不支持「全部时间（all）」窗口，请选择 daily、weekly 或 monthly」），且在读取快照表前判定，**优先于 404**；`/api/rankings` 映射为 400（`validWindows` 只列 `HISTORICAL_WINDOWS = daily/weekly/monthly`）。实时 `window=all` 不受影响。前端 `historical-window.ts` 纯函数负责判定与深链回退：历史模式工具栏禁用「全部」（`disabled`/`aria-disabled` + 原因 `title`），`date=...&window=all` 自动按 `weekly` 请求、toast 提示「历史快照不支持「全部时间」，已切换到「本周」视图」并清理 URL 中的 `window=all`；若仍收到历史 all 的 400 也按同样方式回退，不进入错误态。
- 边缘缓存 TTL：历史 300 秒（`HISTORY_EDGE_TTL_SECONDS`），实时 30 秒；缓存键天然含 `date`。历史响应里 `sources.trending/search` 被刻意置为 `true`（前端用它判断上游故障），判断数据量要看 `sources.snapshots`。

### 缓存与限流

- 所有上游请求都必须经过 `src/lib/cache/index.ts` 的 `withCache(key, ttl, loader)`：两级缓存（进程内 + SQLite `http_cache`）、并发去重、失败时回退 stale 旧数据。**不要在业务代码里直接 `fetch` GitHub**。
- 进程内缓存是有界 LRU（`MEMORY_CACHE_MAX_ENTRIES=256`）：命中刷新顺序，读取到过期条目时淘汰（但本次仍保留作 stale 兜底），写入时清理过期并按 LRU 淘汰；`http_cache` 在 `writeHttpCache` 后按小时节流自动 `pruneHttpCache`（保留 7 天供 stale 兜底），Cron `prune=1` 保持每日显式清理。
- 公开 `GET /api/rankings` 在边缘缓存之前按 IP 做固定窗口限流（`src/lib/rate-limit.ts`：120 次/60 秒，优先 `cf-connecting-ip`，其次 `x-forwarded-for` 首段，都没有归并为 `unknown`，超限 429 + `Retry-After`）。`enforceRateLimit` 按路由 `scope`（`rankings` / `repos`）隔离计数桶，两个接口的额度互不挤占；进程内 IP 计数表有界（上限 5000 个 `scope:ip` 条目，满时先清理过期窗口，再按插入顺序淘汰最旧条目）；计数是 per-isolate 尽力而为，多实例下上限按实例数放大；当前部署无独立限流绑定，这是明确取舍。
- TTL：Trending 10 分钟，Search 6 小时。匿名 GitHub API 配额仅 60 次/小时，Search 更严。
- `GITHUB_TOKEN`（`.env`，可选）把配额提到 5000/h，并让 Search 结果更稳定。
- Trending 是 HTML 抓取，页面改版会解析失败：`parseTrendingHtml` 返回空时 `fetchTrending` 抛错以触发 stale 降级。fixture 在 `src/lib/github/__fixtures__/trending-weekly.html`（2026-12-08 真实结构），改解析器后应重新抓取比对。

### 数据库（`src/lib/db/`，Cloudflare D1，绑定名 `DB`）

| 表 | 主键 | 作用 |
| --- | --- | --- |
| `repos` | `full_name` | 仓库最新元数据（stars/forks/topics/created_at…） |
| `snapshots` | `(full_name, date)` | 每日 star 快照，增量计算的唯一可信来源 |
| `ranks` | `(date, window, full_name)` | 每日各窗口的榜单序位，用于 rankDelta |
| `delta_ranks` | `(date, window, full_name)` | 追踪池按日预计算的全站增量榜（每窗口前 200），请求路径只读这张小表 |
| `universe_members` | `full_name` | 追踪池历史成员及其 `last_seen_date`，供保留期清理覆盖掉出当日名单的仓库 |
| `http_cache` | `key` | 上游响应缓存（含过期时间与 stale 回退） |

驱动层是两段式：`src/lib/db/driver.ts` 定义 `DbDriver` 接口（`all/first/run/batch`，**全部异步**）+ 建表 SQL 与 `SCHEMA_STATEMENTS`；`src/lib/db/d1.ts` 是生产唯一实现（每次操作现取 `getCloudflareContext().env.DB`，不缓存绑定，因为 env 是每请求的）；`src/lib/db/sqlite-driver.ts` 只给单测注入（`setDbDriver(createSqliteDriver(':memory:'))`），生产代码不得 import 它。`src/lib/db/index.ts` 里的 SQL 文本保持方言无关（位置参数 `?`），由驱动层适配。

表结构在**每个隔离环境首次访问时自举**（`ensureSchema()`，模块级 Promise 缓存，失败自动重试），全部 `CREATE TABLE IF NOT EXISTS`——D1 没有可预置的空库文件。事务改用 D1 的 `batch()`（语句块内原子），`runBatched()` 按 50 条分块（D1 单条语句参数上限 100，取 90 余量）。

同一天重复写入是幂等的（upsert / 唯一键）；`ranks` 按 `(date, window)` 先删后写整张榜，`snapshots` 保持 upsert 不删除。`delta_ranks` 的 `replaceDeltaRanks` 同样按 `(date, window)` 先删后写，但 201 条语句按 50 条分块跨 batch 非原子：中途失败会记录含 `date/window/rows` 的日志并抛错，该窗口可能缺失或只含部分新行；`refreshUniverse` 在**任一窗口**预计算或写入失败时都不写刷新标记（部分失败仍返回 `ok:true` 并附 `failedWindows`，不清理），同一窗口/整轮同日重跑完整覆盖收敛。追踪池清理改由 `recordUniverseMembers` 记录历史成员，`pruneUniverseSnapshots(retentionDays)` 清理过期成员快照，同时用 `NOT EXISTS ranks` 保护同日上榜的候选池快照（P2-6）。`upsertRepos(repos, { partial })`：仅在 Trending 命中、未被 Search 合并的仓库用 `partial:true` 写入——`created_at/pushed_at/license` 用 `COALESCE(excluded.x, repos.x)` 不覆盖已有真实值，`topics/issues` 仅在新值非空/非零时覆盖，`description/language` 用 `COALESCE(NULLIF(excluded.x, ''), repos.x)` 避免空串/null 擦掉真实值，stars/forks 任何模式下都直接覆盖为最新值。`POST /api/snapshot` 的进程内防重入是按 window 隔离的 `Map<TimeWindow, Promise>`，不同窗口互不阻塞/复用。批量读用 `getSnapshotHistories(fullNames, days)` 与 `getRanksAt(window, date)` 一次取回整组数据——Workers 里每次查询都是到 D1 的真实往返，`getSnapshotHistory`/`getRankAt` 的单仓库版本只留给详情页用。

### 快照写入鉴权与元数据补全

- `/api/snapshot` 是唯一会消耗上游配额**并写库**的入口，因此除跨站校验外还有共享令牌：`isSnapshotAuthorized(headers, context?)` 接受 `Authorization: Bearer <token>` 或 `x-snapshot-token`（Bearer 优先），逐字符 XOR 累积做常量时间比较，返回值只有 reason、**绝不回显令牌**。`SNAPSHOT_TOKEN` 未配置时：`ALLOW_INSECURE_SNAPSHOT=1` 显式放行；生产运行时且 Host 非本地返回 `missing-config-production`，route 返回 **503**（生产 fail-closed）。生产运行时判定统一走 `src/lib/runtime-env.ts` 的 `isProductionRuntime`（鉴权与错误响应共用）：`NEXTJS_ENV === 'production'` 或 `NODE_ENV === 'production'` 即生产，**两者都未设置/空串/未知值时按生产处理**（仅显式 `development`/`test` 才视为非生产）；Host 严格解析：拒绝空白/路径/用户信息/反斜杠、非法端口（必须 1–65535 纯数字）、畸形 IPv6（如 `[::1]evil`、`[::1evil`）与非法 label，仅 `localhost` / `*.localhost` / `127.0.0.1` / `::1` 视为本地，缺失或畸形 Host 保守视为非本地。其余本地开发场景返回 `ok + missing-config` 并只 warn 一次。生产必须配置（`wrangler secret put SNAPSHOT_TOKEN`）；`worker.ts` 的 Cron 与 `scripts/snapshot.ts` 都只在环境里有该变量时才附加头。
- `/api/health` 200 响应带 `warnings` 数组（`getSecurityWarnings`）：未配置 `SNAPSHOT_TOKEN` 时返回 `SNAPSHOT_TOKEN_MISSING` 告警，仅暴露配置状态文案、绝不输出令牌值。
- 内部错误（500/503）统一走 `src/lib/api-errors.ts` 的 `createInternalErrorResponse`：生成 `requestId`，服务端 `console.error` 记录 `[tag] requestId=...` 与原始异常；响应体只返回 `{ error, requestId, ...extra }`（如 health 的 `{ ok:false }`）。原始 `detail` 默认不回显，仅当 `isProductionRuntime` 判定为非生产（显式 `development`/`test`）且 `EXPOSE_ERROR_DETAIL=1` 时才附加（`NEXTJS_ENV=production`、两者未设置/空串或未知值都不回显）；业务错误（400/401/403/404/429 与 `/api/snapshot` 的 `SnapshotUnavailableError` 503）保持既有结构。
- **页面上的「快照」按钮在配置令牌后必然 401**（浏览器不可能持有密钥）。前端据此把按钮锁死并提示「数据由每日定时任务自动更新」，同时跳过惰性自动快照；这是刻意取舍，不是 bug。
- 每次快照写库**之后**调用 `enrichMissingMetadata(pool.repos)`：只挑 `createdAt`/`pushedAt` 缺失的仓库，去重后单次最多补 10 个（`ENRICH_DEFAULT_LIMIT`）、并发 3、总时间预算 8 秒（`Promise.race` 独立超时，预算耗尽停止发起新请求；预算只约束 `fetchRepoDetail` 请求，`upsertRepos` 写库不计入——D1 单行本地写不产生外部等待，拼进 race 反而可能在写入成功后误判 failed，且不向 `fetchRepoDetail` 透传 `AbortSignal` 是因为 `EnvHttpProxyAgent` 支持不完整、底层已有硬超时）；单条失败/超时只计数并 warn，存在失败或预算耗尽时再输出一行汇总 warn，绝不抛出；失败仓库不做持久负缓存，下一次快照会在上限与预算内重试。结果 `EnrichmentResult = {attempted, succeeded, failed, skipped, budgetExhausted}`，`skipped` 含超限与预算耗尽未处理数量，`budgetExhausted=true` 区分时间预算耗尽；补全失败/超时不影响已落库快照的成功语义。顺序不能反——补全放到写快照之前，慢请求会把写入时点拖过 UTC 日界，`date` 就会落到错误的一天。
- 补全写进 `repos` 表，而候选池是每次按上游实时响应现拼的，所以 `loadRepoPool` 末尾必须用 `getRepos()` 把库内记录**回填**到 Trending 独有仓库上（`fillFromStored`，只填空缺字段，不覆盖上游的 star/fork/description）。漏了这一步，补全只对详情抽屉生效，榜单/年龄散点图里这些仓库仍显示「元数据缺失」。

## API 契约
- `GET /api/rankings?window=&dimension=&language=&topic=&keyword=&limit=&date=` → `DashboardResult`（`DashboardData` + `total/limit/windowLabel/deltaSource/deltaSources`），定义在 `src/lib/rankings/service.ts`。非法 `window`/`dimension`/`date` → 400 并回显合法值；`date` + `window=all` → 400 `{error:'历史快照不支持「全部时间（all）」窗口，请选择 daily、weekly 或 monthly', validWindows:['daily','weekly','monthly'], validDimensions}`，且在读取快照前判定、优先于 404（实时 `window=all` 不受影响）；`date` 合法但无快照（受支持窗口）→ 404 `{error:'该日期没有快照', date}`；`limit` 收敛到 [1,50]，默认 20；筛选为 AND、大小写不敏感，且 `language`/`topic`/`keyword` 去空白后长度 ≤ 64 并受各自字符集限制（route 预校验长度、service 校验长度与字符集，非法 → 400 且不触上游）。入口限流（`rankings` 独立计数桶，120 次/60 秒）超限 → 429 JSON + `Retry-After`。`DashboardData.degraded`（必填 `boolean`）为 `true` 表示 Trending 与 Search 两条上游**全部**失败（含缓存也救不回）——此时 `updatedAt` 为空字符串，前端必须渲染错误态而不是伪装成「实时空数据」；只要有一条上游成功就是 `false`，与 `stale`（是否在用过期缓存）是两个独立维度。
- `GET /api/snapshot-dates` → `{ dates: string[] }`（降序、最多 90 个，来自 `ranks` 表里存在名次的日期；空库返回 `[]`）；读取失败 → 500 `{error, requestId}`。前端据此决定是否渲染历史入口。
- `GET /api/repos/[...slug]`（slug = `owner/name`）→ `{ fullName, repo, window, history, delta, deltaSource }`，未收录返回 404；路径经统一 `isValidRepoFullName` 校验（恰好两段、owner 按 GitHub 用户名规则收紧：≤39 且首尾非连字符、只允许字母数字与连字符；name ≤100 且允许 `[A-Za-z0-9_.-]+`，因此 `.github` 等点开头仓库名合法，但显式拒绝 `.`/`..` 点段），非法 400 且不触数据层/上游；入口接入 `enforceRateLimit`（独立 `repos` scope，429 + `Retry-After`）。
- `GET /api/history?fullName=&days=` → `{ fullName, days, points }`，无快照返回空数组；`fullName` 复用同一仓库全名校验（非法 400），`days` 限制 1–365 默认 30。
- `POST /api/snapshot?window=&prune=` → 仅 POST；`window` 可放查询串或 JSON 体，**查询串优先**；`prune=1` 顺带清理过期缓存（Cron 用）。校验顺序固定为 **跨站 403 → 鉴权（401/503）→ 参数 400 → 采集**：跨站请求（`Origin` 与 `Host` 不一致）→ 403 `{error}`；`SNAPSHOT_TOKEN` 已配置而请求不带正确令牌 → 401 `{error:'未授权：缺少或错误的快照令牌'}`；生产运行时（`isProductionRuntime`：`NEXTJS_ENV` 或 `NODE_ENV=production`，两者均未设置/空串/未知值也按生产处理；Host 严格解析后非本地）未配置令牌且未设 `ALLOW_INSECURE_SNAPSHOT=1` → 503 `{error:'快照写入已禁用：未配置 SNAPSHOT_TOKEN'}`；两条上游全部失败 → 503 `{ok:false, error, sources}`；其余失败 → 500 `{error, requestId}`；成功 → 200 `{ok:true, window, date, repos, snapshots, sources, enriched}`（`enriched = {attempted, succeeded, failed, skipped, budgetExhausted}` 是快照后的元数据补全统计，**失败/超时不影响快照成功语义**）。响应体形状因状态码而异，消费方必须先判状态码再读字段（`SnapshotResponse` 类型全部字段可选）。
- `GET /api/health` → 200 `{ok:true, checkedAt, db:{repos, snapshots, ranks, cacheLive, cacheExpired, lastSnapshotDate, deltaRanks:{latestDate, rows}}, warnings:[{code,message}]}`（`deltaRanks` 反映追踪池预计算是否在正常产出；未配置 `SNAPSHOT_TOKEN` 时 `warnings` 含 `SNAPSHOT_TOKEN_MISSING`，不泄漏令牌值）；D1 不可读 → 503 `{ok:false, error, requestId}`。只读、无缓存，可直接接 Uptime 探针。

`GET /api/rankings` 生产环境套了一层边缘缓存（`src/lib/edge-cache.ts`，默认 30 秒，响应头 `x-edge-cache: HIT|MISS`）。注意 Cloudflare Workers 直接返回的 Response **不会**只凭 `Cache-Control` 进入站点缓存，必须显式调用 `caches.default`——这层封装就是干这个的；本地 Node 运行时没有 `caches` 全局，该层自动退化为直通。`withEdgeCache` 默认 `await cache.put` 确保响应返回前写入完成，也可注入 `waitUntil` 交给运行时托管；写入失败只输出带 URL 的警告，不影响返回的 200 响应。

`GET /api/rankings` 上游失败一律降级（优先用缓存 stale 数据，否则空数据集）但仍返回 200（只有参数错误才是 400），用 `degraded`/`stale` 两个字段表达降级程度；`POST /api/snapshot` 语义不同——它要把采集结果写入数据库，两条上游全失败时没有数据可写，因此直接 503 而不是假装成功。

## 前端结构

- `src/app/page.tsx` 是服务端壳，只负责 `<Suspense>` + 字体/metadata；`src/components/dashboard/DashboardView.tsx` 是唯一的客户端状态机，持有 `window/dimension/language/topic/keyword/date` 并**全部同步到 URL search params**（刷新、复制链接可复现状态）。语言候选目录的缓存 key 由 `language-catalog.ts` 的 `buildLanguageCatalogKey` 生成，包含 `window`、`dimension`、历史 `date` 与 `topic/keyword` 筛选上下文；带 `language` 时补拉目录请求也会带齐 `window/dimension/date/topic/keyword`（不带 `language`），并用响应所属 key 防止旧响应污染新上下文。聚合表增量配色由 `delta-tone.ts` 的 `deltaToneClass` 统一按正/负/零选择 `text-success`/`text-danger`/`text-faint`。
- 历史视图：`date` 是 URL 状态的一部分（`parseDateParam` 三层校验：形状 / 真实日历日 / 不晚于今天，任一层不过就当未指定）。`availableDates` 来自 `/api/snapshot-dates`（失败静默、空数组则不渲染入口），首次榜单成功后再补拉一次，避免惰性快照刚写入的新日期要等刷新。历史态下：工具栏状态区换成「历史快照 · 日期 + 返回实时」、快照按钮禁用、自动快照 effect 提前 return、`showRankDelta` 关闭（否则 null 会渲染成「新上榜」）、条形图强制 `metric='stars'`、六维雷达卡隐藏（六维全含增量，历史全 0 会畸形）、KPI 增量显示「—」、窗口控件禁用「全部」（带 `aria-disabled` 与原因 `title`）且深链 `window=all` 自动回退 `weekly`、toast 提示并清理 URL。筛选态同样通过 `shouldShowRankDelta` 隐藏名次变化列：历史态或 `hasActiveFilters` 为真立即隐藏，非 `star-delta` 维度或 `all` 窗口前置隐藏，切换参数后旧响应（响应所属 `window`/`dimension` 与当前请求不一致）在等新数据期间也保持隐藏；服务端返回 `rankDeltaAvailable` 时以其为准，旧服务端缺省该字段时回退到 `star-delta` + 非 `all` 判断。
- 图表组件在 `src/components/charts/`，**纯展示**：只通过 props 接收数据，不 fetch、不读全局状态；空数据渲染空态（`ChartEmpty`），不画零值图形。数据转换纯函数在 `transforms.ts`，有单测。
- `Chart.tsx` 统一封装 ECharts 按需引入、明暗主题 token、`ResizeObserver` 与 `dispose()`；新增图表类型时在这里补充按需 import，不要整体引入 `echarts`。
- 详情抽屉 `RepoDrawer.tsx` 自行请求 `/api/repos/...` 绘制 `TrendAreaChart`；打开/关闭不得丢失筛选与滚动位置。

## Cloudflare 部署

| 文件 | 作用 |
| --- | --- |
| `wrangler.jsonc` | Worker 名 `github-pulse`、`main: worker.ts`、D1 绑定 `DB`、Assets 绑定 `ASSETS`、Cron `17 2 * * *` |
| `worker.ts` | 自定义入口：`fetch` 透传 `.open-next/worker.js`，新增 `scheduled`（Cron） |
| `open-next.config.ts` | `defineCloudflareConfig({})`，未启用 ISR/增量缓存 |
| `next.config.ts` | 顶层调用 `initOpenNextCloudflareForDev()`，让 `next dev` 也能拿到本地 D1 绑定 |

界面（控制台连 GitHub 自动构建）部署的完整步骤见 `docs/deploy-cloudflare-dashboard.md`：构建命令必须是 `npx opennextjs-cloudflare build`，且**不能用 Cloudflare 的 Next.js 预设**（那是 Pages + next-on-pages，只支持到 Next 15.5）。

要点：

- **`scheduled` 必须走 `openNextWorker.fetch(...)`，不能用全局 `fetch`**：D1 绑定与 `getCloudflareContext()` 依赖 OpenNext 建立的 AsyncLocalStorage 上下文；`global_fetch_strictly_public` 也禁止 Worker 回环请求自己的公网域名。Cron 串行跑 daily/weekly/monthly，单窗口失败只记日志。
- 生产密钥用 `wrangler secret put GITHUB_TOKEN`（模板 `init.js` 会把字符串绑定写进 `process.env`，所以 `client.ts` 里读 `process.env.GITHUB_TOKEN` 可正常工作）。**Cloudflare 共享出口 IP 极易打满匿名 60 次/小时配额，线上必须配 token。** 另需 `wrangler secret put SNAPSHOT_TOKEN`：生产运行时（`isProductionRuntime`：`NEXTJS_ENV` 或 `NODE_ENV=production`，两者均未设置/空串/未知值也按生产处理）且 Host 非本地地址未配置时 `/api/snapshot` 会 fail-closed 返回 503，`/api/health` 的 `warnings` 也会提示；`ALLOW_INSECURE_SNAPSHOT=1` 仅作受控环境逃生开关。
- 进程内缓存（`memory` Map）与快照防重入 `snapshotInFlight` 是 per-isolate 的，跨实例靠 D1 的 `http_cache` 表兜底；这不是 bug，不要试图用全局变量修。
- 首次部署顺序：`wrangler login` → `wrangler d1 create github-pulse` → 把返回的 `database_id` 填进 `wrangler.jsonc` → `npm run deploy`。表结构不用手动初始化（首次请求自举）。仓库当前 `database_id` 已绑定原维护者的专用 D1（不是占位符），换账号/新环境必须替换成自己创建的库 ID；是否把默认 id 改为占位符待 owner 最终定夺。
- 本地验证 Cron：`npx wrangler dev --test-scheduled`，然后 `curl "http://127.0.0.1:8787/cdn-cgi/handler/scheduled?cron=17+2+*+*+*"`。注意本地预览同样加载 `wrangler.jsonc` 的 `NEXTJS_ENV=production`，内部 Cron 请求指向 `https://github-pulse.internal`（非本地 Host；Host 缺失同样视为非本地），未配置 `SNAPSHOT_TOKEN` 时 `/api/snapshot` 会 fail-closed 返回 503；先在 `.dev.vars` 配置 `SNAPSHOT_TOKEN`，或临时设置 `ALLOW_INSECURE_SNAPSHOT=1`。

## 项目约定

- **所有代码注释与 JSDoc 使用简体中文**，注释解释「为什么」而非复述代码；导出的组件/函数必须有文档注释。用户可见文案中文，标识符英文。
- 无新依赖偏好：图标为内联 SVG，样式只用 Tailwind 4 的 `@theme` token（`src/app/globals.css`），不引入 UI 库。
- 根目录 `AGENTS.md` 由 `next dev`/`next build` 自动生成并会重写，不要手改或删除。
- 修改数据口径或 API 契约时，同步更新 `openspec/specs/`（或进行中的 `openspec/changes/<change>/specs/`）、`README.md` 与对应单测；`service.test.ts` 用 `vi.hoisted` mock 掉了 db 与两个上游模块，新增逻辑要保持零真实网络请求；`service-consistency.test.ts` 则注入 `better-sqlite3` 内存驱动（`createSqliteDriver(':memory:')`）走真实 SQL，覆盖快照名次与实时榜单一致性及同日 `ranks` 整榜替换，仅 mock 上游与追踪池编排。API 路由单测（`src/app/api/*/route.test.ts`）依赖 `vitest.config.ts` 的 `@/*` 路径别名，mock service/DB 后验证路由入口的鉴权、限流顺序与状态码映射。

## 开发环境陷阱（踩过，务必记住）

- **必须用 `http://localhost:3000` 访问，不要用 `127.0.0.1` / 局域网 IP / 端口转发域名。** Next 16 的 dev server 默认只放行 `Origin` 为 `localhost`、`*.localhost` 的请求（实现见 `node_modules/next/dist/server/lib/router-utils/block-cross-site-dev.js`），其他来源访问 `/_next/*` 会被打断，HMR 的 WebSocket 直接被拒（raw socket 被 `end('Unauthorized')`，抓包表现为非法 HTTP 响应）。后果极具迷惑性：页面 HTML 与静态 chunk 都返回 200，但 Turbopack 客户端永远不完成引导、React 不水合，于是**永远停在服务端渲染出来的骨架屏**——没有任何 `/api` 请求发出，控制台也没有 `[HMR] connected`。判断方法：正常加载时控制台一定有 `[HMR] connected`。`next.config.ts` 里的 `allowedDevOrigins` 已预置 `127.0.0.1` 等常用入口，改用其它主机名/域名时需自行添加并**重启** dev server（配置热更新不生效）。
- **不要在 `next dev` 运行期间执行 `npm run build` / `npm run preview`**：它们与 dev server 共用 `.next`，生产构建会重写 dev 的 chunk 与 manifest，可能让运行中的 dev server 变成「chunk 200 但不水合」的坏状态。要在不动用户 dev server 的前提下验证 Cloudflare 构建，把项目 rsync 到同一文件系统的临时目录、`cp -al node_modules`（硬链接，`/tmp` 常是另一设备会失败）后再构建。
- **D1 的 `exec()` 按行切分执行**：跨行的建表语句会被当成「第一个换行处截断的语句」并报 `D1_EXEC_ERROR ... incomplete input`。本项目因此删掉了驱动里的 `exec`，建表一律拆成 `SCHEMA_STATEMENTS` 走 `batch()`。往 schema 里加表/索引时必须同样保持「一条语句一个元素」。
- **接口的查询串参数与请求体参数必须都读**：`worker.ts` 的 Cron 用 `?window=` 传窗口，而 `/api/snapshot` 最初只读 JSON 体，结果三个窗口实际都跑了默认窗口，日志却三条都打「完成」——错误完全静默。规则：凡是由内部 Cron/脚本调用的接口，参数解析要显式覆盖两种入口，并写一条 400 校验用例。
- **库把函数 `toString()` 内联进 HTML 的写法在 Worker 上会炸**：Worker 产物经 esbuild 的 keepNames 变换后，序列化出的函数体会带上 `__name(fn, "fn")` 调用，浏览器里没有这个 helper，于是 `ReferenceError: __name is not defined`——只在线上出现，本地 dev 完全正常。next-themes 的引导脚本正是这种写法，已由 `src/components/theme/ThemeBootstrap.tsx`（手写纯 JS 字符串）替代，并给 `ThemeProvider` 传 `scriptProps={{ type: 'application/json' }}` 让它那段坏脚本不再执行。新增依赖或升级主题/分析类库后，务必用线上地址跑一遍 `E2E_BASE_URL=... npm run test:e2e`（用例会把 pageerror 当成失败）。
- 本地 D1 数据在 `.wrangler/state/`（已 gitignore）；删掉该目录即清空本地库，下次访问会自动重建表。
- 本机出网经系统代理（`HTTP_PROXY` / `NODE_USE_ENV_PROXY=1`），Node 22 undici 的 `EnvHttpProxyAgent` 对 `AbortSignal` 的支持不完整，因此 `src/lib/github/client.ts` 用 `Promise.race` 做了独立硬超时兜底，抓取一律走 `ghFetch` / `rawFetch`，**禁止直接裸 `fetch()` 访问外网**。
- **追踪池只由 Cron daily 与 `POST /api/snapshot?universe=1` 触发，同日只跑一次**：它要消耗 10 页 Search（约 1000 仓）并重算三张增量榜，放进每次快照会打满配额。Cron 编排抽在 `src/lib/cron/scheduled.ts`（`worker.ts` 委托调用）：只在 daily 窗口附带 `universe=1`，最后窗口附带 `prune=1`；不要把它加进 weekly/monthly 或页面自动快照。带 `universe=1` 的快照必须先刷新追踪池再计算/写入当日 `ranks`（顺序反了会让 ranks 读到昨天的 `delta_ranks`）。刷新标记保存上次摘要（兼容旧 `{date}`），同日去重返回原摘要并带 `deduped: true`；三个窗口预计算全失败时返回 `ok:false`、不清理也不写刷新标记，允许同日重试；部分窗口失败仍 `ok:true` 并附 `failedWindows`，但同样不写刷新标记、不清理，同日后续触发会重新抓取并完整覆盖收敛。
- **未配置 `GITHUB_TOKEN` 时追踪池只取前 3 页**（300 仓）：Search 匿名限额只有 10 次/分钟，10 页连续请求会触顶并连带拖垮候选池的 Search。这是刻意的配额保护，不是漏取；配置 token 后才会全取 10 页。

