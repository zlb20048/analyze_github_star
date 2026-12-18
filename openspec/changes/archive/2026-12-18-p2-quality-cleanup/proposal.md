# Proposal

## Why

审批只读评审提出的 P2 质量项以及 P1 评审遗留的非阻断观察尚未收口：

1. API 500/503 响应直接把内部异常 `detail` 回显给调用方，生产环境存在信息泄漏风险。
2. `/api/repos` 与上游详情 URL 允许 `.` / `..` 及其他非规范仓库名段，路径校验与编码不严格。
3. `withEdgeCache` 用 `void cache.put(...)` 写缓存，Response 返回后后台写入未必完成，且失败观测不足。
4. `upsertRepos(partial)` 会让 Trending 的空 `description` / `language` 覆盖 Search 已补全的真实值。
5. 追踪池预计算榜 `replaceDeltaRanks` 跨 batch 非原子，失败窗口与重试路径未记录；追踪池快照清理只覆盖当日名单，掉出名单的历史成员快照会永久残留。
6. `refreshUniverse` 同日去重只能返回全零摘要，且三窗口预计算全部失败仍写刷新标记并返回成功，阻断同日重试。
7. 规格、文档、测试数量与实际实现存在字段名/契约漂移（Trending 解析失败行为、`stars`/`delta` 字段、语言聚合无「平均增量」、CLAUDE 硬编码用例数、归档 tasks 的 `universeCount` 与 `chunkValues ≤500`）。
8. 部署文档把 D1 `database_id` 写成占位符，而仓库已绑定专用库；需说明新账号需替换，id 本身待 owner 最终定夺。
9. 前端语言候选目录缓存只按窗口、不感知历史日期与筛选上下文；聚合表负数增量仍渲染成功色。
10. 测试覆盖与 P1 安全观察仍有缺口：部分 API route、worker Cron、快照脚本参数/超时、追踪池边界；生产判定只看 `NEXTJS_ENV`；Host 解析对畸形值不严格；`/api/repos` 无限流。

## What Changes

- **API 错误响应（P2-1）**：新增共享 helper，500/503 响应返回 `{ error, requestId }`，`detail` 仅写入服务端日志；生产判定与鉴权共用 `isProductionRuntime`（`NEXTJS_ENV`/`NODE_ENV` 任一为 `production`、均未设置/空串/未知值都按生产），仅显式 `development`/`test` 且 `EXPOSE_ERROR_DETAIL=1` 时回显 `detail`。六个 API 路由统一使用。
- **仓库名校验与编码（P2-2）**：新增仓库全名校验纯函数（两段；owner 按 GitHub 用户名规则 ≤39、首尾非连字符、仅字母数字与连字符；name ≤100 且允许 `[A-Za-z0-9_.-]+`，接受 `github/.github` 等点开头仓库名，显式拒绝 `.`/`..`）；`/api/repos` 与 `fetchRepoDetail` 复用，上游 URL 逐段 `encodeURIComponent`。
- **边缘缓存（P2-3）**：`withEdgeCache` 默认 `await cache.put`（确保完成），支持注入 `waitUntil`；写入失败输出带请求 URL 的警告日志。
- **partial 写入（P2-4）**：`upsertRepos(partial)` 对 `description`/`language` 使用 `COALESCE(NULLIF(excluded.x, ''), repos.x)`。
- **预计算榜写入与追踪池清理（P2-5 / P2-6）**：`replaceDeltaRanks` 失败记录上下文日志并向上抛出，文档化失败窗口与重试收敛；`refreshUniverse` 在任一窗口失败时都不写刷新标记（部分失败返回 `ok=true` + `failedWindows`），同日重试完整覆盖收敛；新增 `universe_members` 表记录历史成员，`pruneUniverseSnapshots` 按保留期清理成员快照且保护存在当日 `ranks` 的快照。
- **追踪池刷新语义（P2-8）**：刷新标记保存上次摘要，同日去重返回上次摘要并标记 `deduped=true`；任一窗口预计算/写入失败不写标记，三窗口全部失败返回 `ok=false`，允许同日重试。
- **规格与文档纠偏（P2-7 / P2-9 / P2-10 / P2-11）**：同步 ingestion/rankings/experience specs；修正归档 tasks 勘误；CLAUDE 去硬编码测试数量与用例数；部署文档说明已绑定专用 D1 库及新账号需替换；不修改 `wrangler.jsonc` 的 `database_id`。
- **前端体验（P2-12 / P2-13）**：语言候选目录按 `window+dimension+date+topic+keyword` 缓存并带日期/维度/筛选请求；聚合表增量按正/负/零选色与 `RankDeltaBadge` 一致。
- **测试与 P1 遗留（P2-14 ~ P2-17）**：补齐 route/worker/script/universe 等单测；生产判定统一为 `isProductionRuntime`（兼看 `NEXTJS_ENV`/`NODE_ENV`，均缺失/空串/未知值按生产）；严格解析 Host；`/api/repos` 接入按路由 `scope` 隔离的 IP 限流；确定性替换 20ms 预算用例；核对 P2-15/16/17 已覆盖项并补失败摘要日志与文档。
- **评估不修改**：历史 `star-delta` 名次语义（P2-7）、`withCache` 过期清理（P2-15，P1-6 已覆盖）、`rankDeltaAvailable` 语义（P2-17，P1-8 已覆盖）、补全 8 秒预算是否包住写库（保留现状并记录取舍）。

## Capabilities

### New Capabilities

（无新增能力）

### Modified Capabilities

- `github-data/ingestion`：修正 Trending 字段与解析失败契约；明确追踪池同日摘要、任一窗口失败不写标记（部分失败附 `failedWindows`）、成员清理、预计算失败窗口、鉴权生产判定（含空串/未知值）与严格 Host 解析、补全失败记录语义。
- `dashboard/rankings`：修正 star 增量榜与语言聚合字段/指标口径；新增仓库详情路径校验（owner 收紧、name 允许点开头并拒绝 `.`/`..`）与按路由 scope 隔离的速率限制要求。
- `dashboard/experience`：新增语言候选目录上下文（含 dimension）与缓存要求、聚合表增量配色要求、API 错误响应脱敏与请求标识要求（生产判定与鉴权统一）。

## Impact

- 代码：`src/lib/api-errors.ts`（新增）、`src/lib/runtime-env.ts`（新增）、`src/lib/repo-name.ts`（新增）、`src/lib/cron/scheduled.ts`（新增）、`src/components/dashboard/language-catalog.ts`（新增）、`src/components/dashboard/delta-tone.ts`（新增）、六个 API route、`src/lib/edge-cache.ts`、`src/lib/rate-limit.ts`、`src/lib/db/index.ts`、`src/lib/db/driver.ts`、`src/lib/github/search.ts`、`src/lib/rankings/universe.ts`、`src/lib/rankings/service.ts`、`src/components/dashboard/DashboardView.tsx`、`src/components/dashboard/AggregateTable.tsx`、`worker.ts`、`scripts/snapshot.ts`。
- API：新增 500/503 `requestId`，生产移除 `detail`；`/api/repos` 增加 400 严格校验与独立 scope 的 429 限流；`/api/history` 复用同一仓库名校验；追踪池响应新增 `deduped` 与部分失败时的 `failedWindows`。
- 数据：新增 `universe_members` 表（首次访问自动建表）；`wrangler.jsonc` 不改。
- 文档：`CLAUDE.md`、`README.md`、`docs/deploy-cloudflare-dashboard.md`、`.env.example`、归档 tasks 补注。
