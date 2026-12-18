# Design

## Context

- `isSnapshotAuthorized(headers)` 只看 `process.env.SNAPSHOT_TOKEN`，为空即 `ok + missing-config`；`src/app/api/snapshot/route.ts` 对 `!auth.ok` 统一返回 401。`wrangler.jsonc` 在生产变量中固定 `NEXTJS_ENV=production`，本地 `next dev` 不设置该变量，本地 Host 为 `localhost` / `127.0.0.1`。
- `/api/rankings` 的 GET 经过 `withEdgeCache` 后进入 `computeRankings`，没有速率限制入口；筛选参数只经 `textSchema` 限制 1–128 长度。
- `src/lib/cache/index.ts` 的进程内 `memory` Map 没有上限，过期条目只在下次读取同一 key 时被发现且不会被删除（还依赖它做 stale 兜底）。
- `src/lib/db/index.ts` 已有 `pruneHttpCache(retentionMs=7天)`，只在 Cron 的 `prune=1` 分支调用。
- `enrichMissingMetadata(repos, limit=60)` 串行 `fetchRepoDetail` + `upsertRepos`，在 `runSnapshot` 写完 snapshot 后 await。

## Goals / Non-Goals

**Goals:**

- 生产环境漏配 `SNAPSHOT_TOKEN` 时，未鉴权快照写入失败关闭（503），且健康检查可发现该配置缺失。
- 公开榜单接口具备兜底限流；内存缓存与 `http_cache` 都有界并可被测试验证；筛选参数非法输入在任何入口返回 400。
- 单次快照（含 Cron 三窗口）的元数据补全请求数严格受限、可并发但不失控、受总时间预算约束，且补全结果与快照写入成功语义显式分离。
- 保持现有测试与 API 契约向后兼容（除刻意的 fail-closed 新语义与新增字段）。

**Non-Goals:**

- 不引入 Cloudflare Rate Limiting 绑定或外部 KV/Durable Object：当前部署只有 D1 + Assets，绑定变更会破坏「控制台连接 GitHub 自动部署」的零配置路径；内存计数器是明确记录取舍的过渡方案。
- 不引入队列或 `ctx.waitUntil` 异步补全：需要 route 层/OpenNext 上下文注入并在响应返回后继续执行，测试确定性与 Worker 生命周期都更复杂；改用「小批量 + 并发上限 + 时间预算」的同步有界方案，单窗口最多 10 个详情请求。
- 不改变 `http_cache` 7 天保留期与 stale 降级语义。
- 不改变筛选匹配语义（仍是 AND、大小写不敏感、本地子串匹配），只收紧输入边界。
- 不重构前端快照 toast（`enriched` 新字段保持可选）。

## Decisions

### 1. 快照鉴权：生产未配置令牌返回 503，本地开发例外显式化（P1-5）

在 `service.ts` 中把 `isSnapshotAuthorized(headers, context?)` 的 `context` 扩展为可选 `{ env?, host? }`，默认读取 `process.env` 与 `headers.get('host')`，便于单测稳定注入：

- 配置了 `SNAPSHOT_TOKEN`：维持现有 Bearer 优先、`x-snapshot-token` 兜底与常量时间比较；成功/失败 reason 不变（`ok` / `missing-token` / `invalid-token`）。
- 未配置：
  - `ALLOW_INSECURE_SNAPSHOT=1` 显式覆盖 → 放行 `{ok:true, reason:'missing-config'}`。
  - `NEXTJS_ENV === 'production'` 且 Host 非本地（不是 `localhost`、`*.localhost`、`127.0.0.1`、`::1`；缺失 Host 视为非本地）→ 拒绝 `{ok:false, reason:'missing-config-production'}`，route 返回 **503** `{error:'快照写入已禁用：未配置 SNAPSHOT_TOKEN'}`。选 503 而不是 401：这是服务端部署配置缺失，不是调用方凭证错误，且与「两条上游全失败 503」一致地提示服务暂不可用。
  - 其他情况（本地开发、非生产运行时、生产但本地 Host）→ 放行 `{ok:true, reason:'missing-config'}`，route 保持只 warn 一次。
- 新增 `getSecurityWarnings(env?)` 返回 `{code:'SNAPSHOT_TOKEN_MISSING', message}` 数组；`/api/health` 200 响应新增顶层 `warnings: []`。只暴露「是否配置」的布尔状态与告警文案，绝不输出令牌值；既有 `ok/checkedAt/db` 字段不变。

### 2. 公开接口限流：按 IP 固定窗口、内存计数（P1-6a）

新增 `src/lib/rate-limit.ts`：

- `getClientIp(headers)`：优先 `cf-connecting-ip`（Cloudflare 边缘写入，客户端不可伪造），回退 `x-forwarded-for` 第一段，都没有时归并为 `'unknown'`。
- `checkRateLimit(identifier, now = Date.now())`：每 IP 每 60 秒窗口最多 120 次；窗口过期重置计数；返回 `{allowed, limit, remaining, retryAfterSeconds}`。计数表最多跟踪 5000 个 IP，新增时先清过期再按插入顺序淘汰最旧项，防止伪造 IP 头撑爆内存。
- `enforceRateLimit(headers, now?)` 返回 429 `Response`（JSON `{error:'请求过于频繁，请稍后重试'}` + `Retry-After` 整数秒）或 `null`；route 在进入边缘缓存与业务逻辑前调用，被限流的请求不会读取 D1/上游，也不会污染边缘缓存（只缓存 200）。
- 取舍：Workers 多 isolate 下各实例计数独立，总量上限约为「120 × 活跃实例数」，只能防单实例上的突发刷取，不是全局精确限流；注释与 README/CLAUDE.md 明确说明，未来可平滑替换为 Cloudflare Rate Limiting 绑定而不改路由语义。

### 3. 内存缓存 LRU + TTL 淘汰，`http_cache` 写路径节流清理（P1-6b）

`src/lib/cache/index.ts`：

- 常量 `MEMORY_CACHE_MAX_ENTRIES = 256`；命中时把条目重新插入 Map 尾部（Map 迭代顺序即 LRU 顺序）；写入时先删除同 key、清理所有已过期条目，再在超限时从头部淘汰最久未使用条目。
- 读取遇到过期条目时从 `memory` 删除以释放容量，但保留局部变量 `mem` 作为本次 `loader` 失败时的 stale 兜底（与持久化旧数据语义一致，不破坏现有并发降级单测）。
- 导出 `getMemoryCacheSize()` 供单测断言上限与淘汰行为；`clearMemoryCache()` 语义不变。

`src/lib/db/index.ts`：

- `writeHttpCache` 成功后调用 `maybeAutoPruneHttpCache`：模块级节流（默认 1 小时一次）执行 `pruneHttpCache()`（沿用 7 天保留期），失败只 warn 不抛出，不影响本次写入结果。Cron `prune=1` 保留为每日显式清理。导出 `resetHttpCachePruneThrottle()` 供单测重置时钟节流。

### 4. 筛选参数长度与字符集校验（P1-6c）

在 `service.ts` 定义 `MAX_FILTER_LENGTH = 64` 与规则函数 `validateFilters(params)`：

- `language`：`/^[\p{L}\p{N} .+#_-]+$/u`（覆盖 `C++`、`C#`、`Jupyter Notebook`、`Objective-C` 等）。
- `topic`：`/^[A-Za-z0-9][A-Za-z0-9-]*$/`（GitHub topic 语义）。
- `keyword`：`/^[\p{L}\p{N} ._+#@/-]+$/u`（允许常见仓库名/描述字符，拒绝控制字符、引号、反斜杠、分号等）。
- 任一条件超长或字符不符即抛出 `InvalidQueryError`（API 层映射 400），且校验发生在 `loadRepoPool` / DB 读取之前，不触发任何上游请求。`getDashboardData` 与 `getHistoricalDashboardData` 共用该校验；route 的长度预校验同步到 64，字符集由 service 统一兜底，避免两处规则漂移。

### 5. 快照元数据补全预算化（P1-7）

`service.ts` 调整 `enrichMissingMetadata(repos, limit = 10, options?)`：

- 默认单次请求上限 10、并发 3、总时间预算 8000ms；先完整扫描出符合条件的唯一仓库列表（按 fullName 去重），只取前 `limit` 个作为候选。
- 多个 worker 共享候选索引，每次领取前检查 `now() >= deadline`，耗尽即停止领取新候选；每个进行中的请求与「剩余预算」做 `Promise.race` 超时，超时计入 `failed`，底层请求即使挂起也不会拖住快照响应。
- 单个请求失败与超时都只 warn 并计数 `failed`，绝不向上抛；快照的 `repos/snapshots/ranks/snapshots` 已在补全之前落库，因此补全预算耗尽/超时不会改变快照成功语义。
- `EnrichmentResult` 扩展为 `{attempted, succeeded, failed, skipped, budgetExhausted}`：`skipped = 符合条件的唯一仓库数 - attempted`（包含超出单次上限与预算耗尽两种）；`budgetExhausted = attempted < 候选数`，用于显式区分「时间预算耗尽提前停止」与「正常处理完前 limit 个（其余因单次上限跳过）」。`SnapshotResponse` 前端类型同步为可选新字段，兼容旧服务端。
- `options` 支持注入 `concurrency`、`timeBudgetMs`、`now` 以便单测确定性验证预算与并发上限。

## Risks / Trade-offs

- 生产未配置 `SNAPSHOT_TOKEN` 改为 503 后，已有部署若漏配 secret，Cron 快照会失败（这正是需要暴露的配置错误）；`/api/health` 的 `warnings` 会提示修复，文档与部署步骤已强调 `wrangler secret put SNAPSHOT_TOKEN`。受控环境可用 `ALLOW_INSECURE_SNAPSHOT=1` 临时放行，但该开关不应在生产长期开启。
- 内存限流与缓存都是 per-isolate 的：多实例下速率上限按实例数近似放大、缓存条目按实例独立计数；属于性价比取舍，文档明确说明。
- 补全从 60 降到 10 会让元数据完整度收敛变慢（每个窗口每天最多补 10 个，候选池约百级），但降低了 Cron 子请求/超时风险；缺失项在下一次快照或用户打开详情抽屉时仍会按需补全。
- 内存缓存最大 256 条：极端多种筛选组合下会提前淘汰旧条目并回落到 D1 `http_cache`，只影响跨实例缓存命中率，不影响正确性。
- 并发请求的剩余预算超时使用 `setTimeout` 计时器，需在每个请求 settle 后清理，避免测试进程残留计时器。
