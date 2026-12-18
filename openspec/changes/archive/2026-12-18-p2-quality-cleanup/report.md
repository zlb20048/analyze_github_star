# P2 质量收口变更报告

- **Change 名称**：`2026-12-18-p2-quality-cleanup`
- **归档路径**：`openspec/changes/archive/2026-12-18-p2-quality-cleanup/`
- **分支**：`fix/p2-quality-cleanup`（基于 `a34ec6b`，改动保持未提交，未 commit/push，未改全局 git 配置，未改 `wrangler.jsonc` 的 `database_id`）

## 每项结论（1–18）

1. **P2-1 API 500/503 脱敏**：新增 `src/lib/api-errors.ts`（`shouldExposeErrorDetail` / `createInternalErrorResponse`）与共享 `src/lib/runtime-env.ts`（`isProductionRuntime`），六个 route（rankings/snapshot/history/health/snapshot-dates/repos）统一返回 `{ error, requestId, ...extra }`，原始异常记录服务端日志；仅运行时非生产（显式 `development`/`test`；`NEXTJS_ENV`/`NODE_ENV` 任一为 `production`、两者未设置/空串/未知值都按生产）且 `EXPOSE_ERROR_DETAIL=1` 回显 `detail`；业务错误结构与 `/api/snapshot` 上游全失败 503 保持不变。已补单测与路由测试（含 `NEXTJS_ENV=production` + `EXPOSE_ERROR_DETAIL=1` 不回显 `detail`）。
2. **P2-2 仓库名校验与编码**：新增 `src/lib/repo-name.ts`（`parseRepoFullName`、`isValidRepoFullName`、`encodeRepoFullNamePath`；owner 按 GitHub 用户名规则 ≤39、仅字母数字与连字符、首尾非连字符；name ≤100 且允许 `[A-Za-z0-9_.-]+`，接受 `github/.github` 等点开头仓库名，显式拒绝 `.`/`..`）；`/api/repos`、`/api/history` 复用校验，`fetchRepoDetail` 校验后逐段 `encodeURIComponent` 构造上游 URL；非法输入 400/抛 `InvalidRepoFullNameError` 且不触缓存/上游。已补测试（含 `.github` 正例）。
3. **P2-3 边缘缓存写入**：`withEdgeCache` 默认 `await cache.put`，支持注入 `waitUntil`；写入失败输出含 URL 的警告日志，仍返回 200。已补默认等待、`waitUntil`、失败告警测试。
4. **P2-4 partial 写入保护**：修正 `buildConflictClause(true)` 对 `description`/`language` 使用 `COALESCE(NULLIF(excluded.x, ''), repos.x)`（全量分支仍直接覆盖）；空串/null 不覆盖真实值，非空新值照常覆盖。已补测试。
5. **P2-5 replaceDeltaRanks 失败窗口**：评估后保留 50 条/批分块（临时表切换不具真正原子性且需多条 DDL/DML）；失败记录含 `date/window/rows` 日志并抛出，注释说明失败窗口与同日重试完整覆盖收敛；`refreshUniverse` 在任一窗口失败时不写刷新标记、不清理（部分失败仍 `ok:true` 并附 `failedWindows`），同日重试完整覆盖收敛；已补中途失败+重试收敛测试与编排层单测。
6. **P2-6 追踪池快照清理**：`driver.ts` 新增 `universe_members(full_name, last_seen_date)`；新增 `recordUniverseMembers`；`pruneUniverseSnapshots(retentionDays)` 按历史成员清理 120 天前快照并用 `NOT EXISTS ranks` 保护同日上榜的候选池快照，同时清理过期成员记录；`refreshUniverse` 写入成员并调用新签名。已更新 mock 与测试（历史成员、ranked 保护、幂等成员写入）。
7. **P2-7 历史 star-delta 语义**：核对 `openspec/specs`、`getHistoricalDashboardData`、`buildRanking`、README/CLAUDE，均一致为「历史 `delta=null`/`deltaSource=insufficient`/`rankDeltaAvailable=false`，`star-delta` 按当日 star 降序」；未改实现语义。
8. **P2-8 追踪池同日摘要与失败重试**：标记 payload 保存上次摘要（兼容旧 `{date}`）；同日去重返回原摘要并带 `deduped:true`，旧标记返回明确零计数+`deduped:true`；任一窗口预计算/写入失败都不写标记也不清理：三窗口全失败返回 `ok:false`，部分失败保持 `ok:true` 并附 `failedWindows`，允许同日重试收敛。已补单测/DB 测试。
9. **P2-9 规格/文档/字段漂移**：更新 ingestion/rankings/experience 规格（Trending 字段与失败契约、`stars`/`delta`、语言聚合无平均增量、新行为场景）；移除 CLAUDE/README 硬编码测试数量，补充错误脱敏、鉴权、追踪池、限流、语言目录、部署说明。
10. **P2-10 归档 tasks 勘误**：修订 `archive/2026-12-10-universe-delta-pool/tasks.md`（`chunkValues` 上限 90、`universeCount` 仅内部计数/响应透出 `universeTracked`、追踪池写 `recordUniverseSnapshots` 并追加 P2-6 成员记录），补充核对结论：其余归档 tasks 未发现字段/数量漂移。
11. **P2-11 wrangler D1 id 与部署文档**：未改 `database_id`；更新 `wrangler.jsonc` 注释、`docs/deploy-cloudflare-dashboard.md`、README 说明仓库已绑定原维护者专用库、新账号必须创建并替换自己的 D1 ID；是否改为占位符标注为待 owner 最终定夺。
12. **P2-12 语言候选目录上下文**：新增 `language-catalog.ts` 纯函数（key 含 `window+dimension+date+topic+keyword`，请求参数含 `dimension/date/topic/keyword` 且不含 `language`）；`DashboardView` 改为上下文 key 缓存/待请求、记录响应所属 key 防旧响应污染、切换上下文立即清空旧展示目录；已补纯函数测试（含维度区分）。
13. **P2-13 聚合表增量配色**：新增 `delta-tone.ts`（正 `text-success` / 负 `text-danger` / 零 `text-faint`），`AggregateTable` 桌面与移动端统一使用；已补测试。
14. **P2-14 测试缺口**：新增 history/repos/snapshot-dates 路由测试，扩展 rankings/snapshot/health 路由测试；抽取 `src/lib/cron/scheduled.ts`（`worker.ts` 委托）并补 Cron 编排测试；`scripts/snapshot.ts` 导出参数解析/`shootSnapshot` 且仅主模块执行 main，补参数/错误/超时测试；补 refreshUniverse 边界测试；确认历史 new-repos 锚点测试已存在。
15. **P2-15 withCache 过期清理**：核对 P1-6 已实现 256 条 LRU、读取过期淘汰、写入清理过期及对应测试，无需改代码。
16. **P2-16 补全失败语义**：核对 P1-7 `skipped`/`budgetExhausted` 与逐条 warn 已实现；补充失败/预算耗尽汇总 warn 日志与测试，并在规格/CLAUDE/README 说明无负缓存、下次快照重试。
17. **P2-17 rankDelta null 语义**：核对服务端 `rankDeltaAvailable`、前端 `shouldShowRankDelta`、规格与测试，未发现不适用 `null` 被隐式当作「新上榜」的残留。
18. **P1 评审遗留观察**：
    - 18.1 生产判定抽为共享 `isProductionRuntime` 供鉴权与错误响应脱敏共用：兼看 `NEXTJS_ENV`/`NODE_ENV`，两者均未设置/空串/未知值按生产 fail-closed，仅显式 `development`/`test` 放行；已补测试与文档。
    - 18.2 严格解析 Host（拒绝 `[::1]evil`、`[::1evil`、`localhost:evil`、非法端口/尾部垃圾等）；已补 fail-closed 测试。
    - 18.3 `/api/repos` 接入 `enforceRateLimit`（429 + `Retry-After`，不读库不触上游）并补路由测试；限流计数 key 增加路由 `scope` 前缀，`/api/rankings` 与 `/api/repos` 使用独立计数桶互不挤占。
    - 18.4 8 秒补全预算仅包 `fetchRepoDetail`、不含 `upsertRepos`、不透传 AbortSignal 的取舍已记录在设计、代码注释与文档。
    - 18.5 原 20ms 预算用例改为 `vi.useFakeTimers()` + `advanceTimersByTimeAsync` 确定性断言。

## 评审修正（item 43）

- **仓库名校验放宽（P2-2 回归）**：`name` 段改为 `^[A-Za-z0-9_.-]+$` 并显式拒绝 `.`/`..`，`github/.github`、`owner/repo-` 等合法仓库名不再被误杀；`owner` 按 GitHub 用户名规则收紧（≤39、仅字母数字与连字符、首尾非连字符）。同步 `repo-name.test.ts`、repos/history 路由测试、`search.test.ts`、rankings spec、README、CLAUDE 与归档文档。
- **部分窗口失败不写刷新标记（P2-5/P2-8 收口）**：`refreshUniverse` 在任一窗口预计算或 `replaceDeltaRanks` 失败时都不写刷新标记、不执行清理（部分失败保持 `ok:true` 并附 `failedWindows`，三窗口全失败保持 `ok:false`），同日重试重新抓取并完整覆盖收敛。补 universe 编排层单测（一个窗口写入失败→不写标记→同日重试完整收敛后写入标记）；同步 db/universe 注释、README/CLAUDE、ingestion spec、design/tasks/report。
- **统一生产判定（P2-1/P2-18 收口）**：新增共享 `src/lib/runtime-env.ts` 的 `isProductionRuntime`，`isSnapshotAuthorized` 与 `shouldExposeErrorDetail` 共用：任一变量为 `production` 即生产，均未设置/空串/未知值按生产 fail-closed，仅显式 `development`/`test` 放行。补 `NEXTJS_ENV=production` + `EXPOSE_ERROR_DETAIL=1` 不回显 `detail`、`runtime-env.test.ts` 及 service 空串/未知值用例；同步 experience spec 与文档。
- **API 契约文档修正（P2-9）**：CLAUDE.md 中 `/api/snapshot-dates`、`/api/snapshot`、`/api/health` 的失败响应改为 `{error, requestId}`（health 503 为 `{ok:false, error, requestId}`），核对 README/docs/`types.ts` 无旧 `detail` 残留。
- **非阻断观察**：
  - 限流计数 key 增加路由 `scope` 前缀（`rankings`/`repos`），两个接口使用独立计数桶互不挤占，补 `rate-limit.test.ts` 隔离用例并更新文档/规格。
  - 语言目录上下文加入 `dimension`，缓存 key 与补拉请求都带当前维度，避免 `new-repos` 下取到 `star-delta` 目录；补 `language-catalog.test.ts` 用例并更新文档/规格。

## 新增/修改文件

- **新增源码**：`src/lib/api-errors.ts`、`src/lib/runtime-env.ts`、`src/lib/repo-name.ts`、`src/lib/cron/scheduled.ts`、`src/components/dashboard/language-catalog.ts`、`src/components/dashboard/delta-tone.ts`。
- **新增测试**：`src/lib/api-errors.test.ts`、`src/lib/runtime-env.test.ts`、`src/lib/repo-name.test.ts`、`src/lib/cron/scheduled.test.ts`、`scripts/snapshot.test.ts`、`src/components/dashboard/language-catalog.test.ts`、`src/components/dashboard/delta-tone.test.ts`、`src/app/api/history/route.test.ts`、`src/app/api/repos/[...slug]/route.test.ts`、`src/app/api/snapshot-dates/route.test.ts`。
- **修改源码**：`src/app/api/{rankings,snapshot,history,health,snapshot-dates}/route.ts`、`src/app/api/repos/[...slug]/route.ts`、`src/lib/edge-cache.ts`、`src/lib/rate-limit.ts`、`src/lib/github/search.ts`、`src/lib/db/driver.ts`、`src/lib/db/index.ts`、`src/lib/rankings/universe.ts`、`src/lib/rankings/service.ts`、`worker.ts`、`scripts/snapshot.ts`、`src/components/dashboard/{DashboardView,AggregateTable}.tsx`、`src/components/dashboard/types.ts`、`vitest.config.ts`、`wrangler.jsonc`（仅注释）、`.env.example`。
- **修改测试**：`src/lib/db/index.test.ts`、`src/lib/edge-cache.test.ts`、`src/lib/github/search.test.ts`、`src/lib/rankings/service.test.ts`、`src/lib/rankings/universe.test.ts`、`src/lib/rate-limit.test.ts`、`src/components/dashboard/language-catalog.test.ts`、`src/app/api/{rankings,snapshot,health,history,repos}/route.test.ts`。
- **文档与规格**：`CLAUDE.md`、`README.md`、`docs/deploy-cloudflare-dashboard.md`、`openspec/specs/{github-data/ingestion,dashboard/rankings,dashboard/experience}/spec.md`、`openspec/changes/archive/2026-12-10-universe-delta-pool/tasks.md`、归档 change 目录。

## 单元测试补充（评审后 15 例）

- 评审后补充 15 例单元测试，覆盖：生产运行时判定与错误脱敏边界（`NEXTJS_ENV=production` + `EXPOSE_ERROR_DETAIL=1`、空串/未知值 fail-closed、`requestId` 回退与唯一性）、限流路由 `scope` 隔离与归一化、仓库名 `.github` 等合法正例、partial 写入空串保护、部分窗口失败不写刷新标记与同日重试收敛、语言目录 `dimension`/空白归一化、Cron 编排与脚本超时边界、聚合表配色等；最终 vitest 28 个文件 / 370 个用例全部通过。
- 核对结论：health route 内部 JSDoc 仍写 `{ok:false, error}`，实际返回 `{ok:false, error, requestId}`（代码注释未改，CLAUDE/README API 契约已按实际更新）；`language-catalog.ts` 的 `dimension` 仅对纯空白回落默认 `star-delta`、不做前后空白裁剪（测试覆盖纯空白，文档未声称裁剪）；`CLAUDE.md` 196 行刷新失败语义已补全为「部分失败仍 `ok:true` 并附 `failedWindows`，但不写刷新标记、不清理」。

## 验证结果

- `npx vitest run`：**28 个测试文件 / 370 个用例全部通过**（基线 18 文件 / 261 用例，+109：实现阶段 94 例 → 355，评审后单元测试补充 15 例 → 370）。
- `npx tsc --noEmit -p .`：通过。
- `openspec validate --all --strict`：4 个 spec 全部通过；change 已归档并合并 delta（`+4 added, ~7 modified`）。
- `git diff --check`：通过。
- 未执行 commit/push；未修改全局 git 配置；`wrangler.jsonc` 仅更新注释，`database_id` 未变。

## 未决取舍

- **P2-11**：`wrangler.jsonc` 保留原维护者专用 `database_id`，是否模板化为占位符需 owner 决定。
- **P2-5**：`replaceDeltaRanks` 仍按 50 条跨 batch 写入，跨批非原子；任一窗口故障时不写刷新标记 + 同日重试收敛，已在注释/规格中明确失败窗口。
- **P2-7**：历史 `star-delta` 维持按当日 star 降序、`delta=null`；若产品需要历史增量口径需另开 change 增加基准快照。
- **P2-16 / 18.4**：补全预算只约束上游详情请求，`upsertRepos` 写库与 `AbortSignal` 透传保持现状（D1 本地写不产生等待；代理层对 AbortSignal 支持不完整，底层已有硬超时）。
- **P2-6**：`universe_members` 为新表，自动建表无需迁移；历史上从未记录过成员的旧快照不会被清理，后续刷新会逐步补齐成员记录。
- **限流**：`/api/rankings` 与 `/api/repos` 使用独立 scope 计数桶（各 120/60 秒），多实例部署下上限仍按实例数近似放大，属于当前无独立限流绑定形态下的已知取舍。
- **部分窗口失败**：重试会重新抓取 Search（不缓存当日已抓名单），仅在故障日发生，换取增量榜最终一致与实现简单。
- **脚本参数解析观察（未改生产代码）**：`scripts/snapshot.ts` 的 `parseWindows` 对 `--window=,` 这类仅含逗号/空片段的输入会返回空数组而非默认窗口，脚本会静默跑 0 个窗口并成功退出，记录为后续小项。
