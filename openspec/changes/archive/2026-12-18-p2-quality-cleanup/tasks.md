# Tasks

## 1. API 错误响应脱敏（P2-1）

- [x] 1.1 新增 `src/lib/api-errors.ts`：`shouldExposeErrorDetail`（仅 `isProductionRuntime` 判定非生产且 `EXPOSE_ERROR_DETAIL=1`）与 `createInternalErrorResponse`（生成 `requestId`、服务端记录原始错误、响应体返回 `{ error, requestId }`，可选 `extra`）；新增共享 `src/lib/runtime-env.ts` 的 `isProductionRuntime` 供鉴权与错误响应共用
- [x] 1.2 六个 API route（rankings / snapshot / history / health / snapshot-dates / repos）的 500/503 内部错误改用共享 helper，保持既有业务错误结构不变
- [x] 1.3 补测试：生产不返回 `detail` 且含 `requestId`；开发 + `EXPOSE_ERROR_DETAIL=1` 回显 `detail`；日志含请求 ID / 原始错误

## 2. 仓库名校验与上游路径编码（P2-2）

- [x] 2.1 新增 `src/lib/repo-name.ts`：两段校验；owner 按 GitHub 用户名规则收紧（≤39、仅字母数字与连字符、首尾非连字符）；name ≤100 且允许 `[A-Za-z0-9_.-]+`（接受 `github/.github` 等点开头仓库名），显式拒绝 `.`/`..`；`encodeRepoFullNamePath` 逐段 `encodeURIComponent`
- [x] 2.2 `/api/repos/[...slug]` 与 `/api/history` 复用校验；`src/lib/github/search.ts` 的 `fetchRepoDetail` 校验并逐段编码上游 URL
- [x] 2.3 补测试：非法段/点段/owner 规则/超长被拒绝（400 且不触上游）；`.github` 等合法点开头仓库名被接受；上游 URL 对特殊字符编码

## 3. 边缘缓存写入完成与观测（P2-3）

- [x] 3.1 `src/lib/edge-cache.ts`：`withEdgeCache` 默认 `await cache.put`，支持注入 `waitUntil`，写入失败输出带 URL 的警告日志
- [x] 3.2 补测试：默认等待写入完成、`waitUntil` 注入路径、写入失败仍返回 200 且记录警告

## 4. partial 写入保护 description/language（P2-4）

- [x] 4.1 `src/lib/db/index.ts` 的 partial ON CONFLICT 对 `description`/`language` 使用 `COALESCE(NULLIF(excluded.x, ''), repos.x)`
- [x] 4.2 补测试：partial 的空串/null 不覆盖旧值，非空新值仍可覆盖

## 5. replaceDeltaRanks 失败窗口与重试（P2-5）

- [x] 5.1 评估并保留 50 条/批分块；失败输出含 `date/window/rows` 的日志并重新抛出；注释说明失败窗口与重试覆盖收敛；`refreshUniverse` 任一窗口失败都不写刷新标记（部分失败返回 `ok=true` + `failedWindows`、不清理）
- [x] 5.2 补测试：批次中途失败抛错并记录日志；同一 `(date, window)` 重试完整覆盖；一个窗口失败不写标记、同日重试完整收敛后写入标记

## 6. 追踪池快照按历史成员清理（P2-6）

- [x] 6.1 `driver.ts` 新增 `universe_members` 表；`db/index.ts` 新增 `recordUniverseMembers`，改造 `pruneUniverseSnapshots(retentionDays)` 按历史成员清理并保护存在当日 `ranks` 的快照；同步清理过期成员
- [x] 6.2 `universe.ts` 刷新时写入成员并调用新清理签名；更新 mock 与测试（掉出名单历史成员、候选池 ranked 快照保留）

## 7. 历史 star-delta 名次语义核对（P2-7）

- [x] 7.1 核对 P1 已澄清的 rankings spec「历史日期查询」与 `getHistoricalDashboardData`/`buildRanking` 实现、README/CLAUDE 一致；不改实现语义

## 8. 追踪池同日摘要与全窗口失败重试（P2-8）

- [x] 8.1 刷新标记 payload 保存上次摘要（兼容旧 `{date}`）；同日去重返回上次摘要并标记 `deduped=true`
- [x] 8.2 任一窗口预计算/写入失败时都不写刷新标记、允许同日重试：三窗口全失败返回 `ok=false`，部分失败保持 `ok=true` 并返回 `failedWindows`
- [x] 8.3 更新 `UniverseResult` 与相关测试（同日摘要、旧标记兼容、全失败不写标记、部分失败仍成功但不写标记、同日重试收敛）

## 9. 规格/文档/测试数量与字段名纠偏（P2-9）

- [x] 9.1 ingestion spec：Trending 字段名与解析失败契约、每日追踪池/预计算/保留期/鉴权/补全语义与实际实现一致；部分窗口失败不写标记
- [x] 9.2 rankings spec：star 增量榜字段 `stars`/`delta`；语言聚合移除「平均增量」，改为 `delta`/`count`/`stars`；仓库名校验（owner 收紧、name 允许点开头并拒绝 `.`/`..`）与路由 scope 限流隔离
- [x] 9.3 去掉 CLAUDE.md 硬编码测试文件/用例数，核对 README/docs 无硬编码数量；同步本次改动说明与 API 契约 `{error, requestId}`

## 10. 归档 tasks 勘误（P2-10）

- [x] 10.1 修订 `archive/2026-12-10-universe-delta-pool/tasks.md`：`chunkValues ≤90`、`universeCount` 仅内部计数/响应透出 `universeTracked`、追踪池快照写 `recordUniverseSnapshots`；检查其余归档 tasks 并记录核对结论（其余归档 tasks 未发现字段/数量漂移）

## 11. wrangler D1 id 与部署文档（P2-11）

- [x] 11.1 不改 `wrangler.jsonc` 的 `database_id`；更新注释与 `docs/deploy-cloudflare-dashboard.md`、README 说明仓库已绑定专用库、新账号需替换，并在 change 中标注待 owner 最终定夺

## 12. 语言候选目录上下文与缓存（P2-12）

- [x] 12.1 新增 `src/components/dashboard/language-catalog.ts` 纯函数（key 含 window+dimension+date+topic/keyword；请求带 dimension/date/筛选上下文且不含 language）
- [x] 12.2 `DashboardView` 按上下文 key 缓存/待请求，防止旧响应污染新上下文；补纯函数测试（含维度区分）

## 13. 聚合表增量配色（P2-13）

- [x] 13.1 新增 `delta-tone.ts` 正/负/零配色；`AggregateTable` 桌面与移动端统一使用；补测试

## 14. 测试覆盖缺口（P2-14）

- [x] 14.1 新增 `history`/`repos`/`snapshot-dates` route 测试；扩展 `rankings`/`snapshot`/`health` route 测试
- [x] 14.2 抽取 `src/lib/cron/scheduled.ts`（worker.ts 委托），补注入 handler 的 Cron 测试
- [x] 14.3 `scripts/snapshot.ts` 导出参数解析与 `shootSnapshot`（仅主模块执行 main），补参数/错误/超时测试
- [x] 14.4 补 refreshUniverse 边界测试与历史 new-repos 核对（P1 已有 `service.test.ts` 历史 new-repos 锚点用例，确认保留）

## 15. withCache 过期内存条目清理核对（P2-15）

- [x] 15.1 核对 P1-6 已实现读取/写入清理过期条目与既有测试，确认覆盖后无需改代码

## 16. 快照补全失败语义与记录（P2-16）

- [x] 16.1 核对 `enriched` 的 `skipped`/`budgetExhausted` 已由 P1-7 实现；补失败/预算耗尽摘要日志与测试，说明重试频率/负缓存取舍

## 17. rankDelta null 语义核对（P2-17）

- [x] 17.1 核对 `rankDeltaAvailable` 在服务端/前端/规格/test 中无隐式 null 约定残留

## 18. P1 评审遗留观察

- [x] 18.1 生产判定抽为共享 `isProductionRuntime` 供鉴权与 `api-errors` 共用：兼看 `NEXTJS_ENV`/`NODE_ENV`，均缺失/空串/未知值按生产处理，仅显式 development/test 放行；补测试与文档
- [x] 18.2 严格解析 Host（拒绝 `[::1]evil`、`[::1evil`、`localhost:evil`、非法端口等）；补 fail-closed 测试
- [x] 18.3 `/api/repos` 接入 `enforceRateLimit`（独立 `repos` scope，429 + `Retry-After`，不访问数据层/上游）并补测试；`/api/rankings` 使用 `rankings` scope，两个计数桶互不挤占
- [x] 18.4 评估补全 8 秒预算是否包住 `upsertRepos`/AbortSignal，在 design/注释中记录取舍（保留现状）
- [x] 18.5 原 20ms 预算用例改为 fake timers 确定性断言，消除并行负载抖动

## 19. 验证与归档

- [x] 19.1 运行 `vitest`、`tsc --noEmit`、`openspec validate --all --strict`、`git diff --check`（全部通过）
- [x] 19.2 归档 change 到 `openspec/changes/archive/2026-12-18-p2-quality-cleanup/`，delta 并入 `openspec/specs/` 后再次 `openspec validate --all --strict`
- [x] 19.3 保持改动未提交（不 commit/push），汇报每项结论、新增测试、验证结果与未决取舍

## 20. 评审修正（item 43）

- [x] 20.1 放宽仓库 name 段为 `^[A-Za-z0-9_.-]+$` 并显式拒绝 `.`/`..`，owner 按 GitHub 用户名规则收紧；更新 repo-name/路由/history/search 测试与 rankings spec/README/CLAUDE
- [x] 20.2 `refreshUniverse` 任一窗口失败不写刷新标记、不清理（部分失败返回 `ok=true` + `failedWindows`）；补单测覆盖一个窗口写入失败→不写标记→同日重试完整收敛；同步 db/universe 注释、README/CLAUDE、ingestion spec、design/report
- [x] 20.3 抽出共享 `isProductionRuntime` 供鉴权与 `api-errors` 共用，空串/未知值按生产 fail-closed；补 `NEXTJS_ENV=production` + `EXPOSE_ERROR_DETAIL=1` 不回显 `detail` 与 service 空串/未知值用例；同步 experience spec
- [x] 20.4 修正 CLAUDE.md API 契约中 `/api/snapshot-dates`、`/api/snapshot`、`/api/health` 的 `{error, requestId}` 描述并核对 README/docs 无残留
- [x] 20.5 非阻断项：限流计数 key 加路由 scope 前缀（`rankings`/`repos` 独立桶）并补测试；语言目录上下文加入 `dimension` 并随补拉请求携带，补测试与文档说明

## 新增测试摘要

最终 28 个测试文件 / 370 个用例全部通过（基线 18 文件 / 261 用例，合计 +109：实现阶段 94 例 + 评审后单元测试补充 15 例）。测试文件 18 → 28（新增 10 个文件、77 例），修改 9 个测试文件共 +32 例：

- 新增测试文件（77 例）：`src/lib/api-errors.test.ts`（12）、`src/lib/runtime-env.test.ts`（4）、`src/lib/repo-name.test.ts`（10）、`src/lib/cron/scheduled.test.ts`（7）、`src/components/dashboard/language-catalog.test.ts`（10）、`src/components/dashboard/delta-tone.test.ts`（4）、`src/app/api/history/route.test.ts`（7）、`src/app/api/repos/[...slug]/route.test.ts`（8）、`src/app/api/snapshot-dates/route.test.ts`（2）、`scripts/snapshot.test.ts`（13）。
- 修改测试文件（+32 例）：`src/lib/db/index.test.ts`（+10：partial 写入空串保护、replaceDeltaRanks 中途失败与重跑收敛、universe_members 记录/清理/ranks 保护、刷新摘要与旧标记兼容）、`src/lib/rankings/universe.test.ts`（+4：同日摘要 deduped、旧标记零计数、部分窗口失败不写标记、三窗口全失败、成员记录失败）、`src/lib/rankings/service.test.ts`（+3：显式非生产放行、NODE_ENV/缺失/空串/未知值生产 fail-closed、补全失败汇总日志）、`src/app/api/rankings/route.test.ts`（+2：500 脱敏 + requestId、开发开关回显 detail）、`src/app/api/snapshot/route.test.ts`（+4：上游全失败 503 保留 sources、非法参数 400、500 脱敏、开发开关回显）、`src/lib/edge-cache.test.ts`（+3：默认等待 put、waitUntil、put 失败告警）、`src/lib/github/search.test.ts`（+4：仓库名校验/编码/`.github` 正例/404 错误类型）、`src/lib/rate-limit.test.ts`（+2：scope 隔离、scope 归一化）、`src/app/api/health/route.test.ts`（用例数不变，强化 503 脱敏与 requestId 断言）。
- 评审后单元测试补充 15 例：覆盖生产运行时判定与错误脱敏边界（`NEXTJS_ENV=production` + `EXPOSE_ERROR_DETAIL=1`、空串/未知值 fail-closed、`requestId` 回退/唯一性）、限流 scope 隔离与归一化、仓库名 `.github` 等正例、partial 写入空串保护、部分窗口失败不写刷新标记与同日重试收敛、语言目录 `dimension`/空白归一化、Cron 与脚本超时边界、聚合表配色等。

## 验证结果

- `PATH="$HOME/.local/opt/node24/bin:$PATH" npx vitest run`：28 files passed，370 tests passed（基线 18 文件 / 261 用例 + 109，其中单测补充 15 例）
- `PATH="$HOME/.local/opt/node24/bin:$PATH" npx tsc --noEmit -p .`：通过
- `openspec validate --all --strict`：4 passed，0 failed
- `git diff --check`：clean
- 相对链接检查：通过（0 断链）

## 文档收尾核对

- `CLAUDE.md`：API 契约补全 `/api/rankings` 限流 `rankings` 独立计数桶与 120 次/60 秒、`/api/snapshot` 生产运行时定义（`NEXTJS_ENV`/`NODE_ENV`、未设置/空串/未知值按生产）、首次部署说明补充 P2-11「原维护者专用 D1 id 需替换，是否模板化待 owner 定夺」；196 行刷新失败语义补全「部分失败仍 `ok:true` 并附 `failedWindows`，但不写刷新标记、不清理」。
- `README.md`：`/api/snapshot` 生产运行时补空串/未知值口径；`/api/snapshot-dates` 补 500 `{ error, requestId }`；`/api/health` 补 503 `{ ok:false, error, requestId }`；单测说明补充错误脱敏、仓库名校验、Cron 编排与脚本参数。
- `docs/deploy-cloudflare-dashboard.md`：P2-11 说明补 owner 定夺事项；`SNAPSHOT_TOKEN` 生产运行时口径补空串/未知值。
- 核对记录：health route 内部 JSDoc 仍写 `{ok:false,error}`（实际 `{ok:false,error,requestId}`，代码注释未改，文档契约已按实际）；`language-catalog.ts` 的 `dimension` 仅纯空白回落默认值、不做前后空白裁剪（文档未声称裁剪）；`scripts/snapshot.ts` 的 `parseWindows` 对 `--window=,` 等仅逗号/空片段返回空数组而非默认窗口、会静默跑 0 窗口并成功退出，记录为后续小项（未改生产代码）。
