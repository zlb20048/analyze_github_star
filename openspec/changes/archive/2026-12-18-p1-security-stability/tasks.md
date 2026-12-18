# Tasks

## 1. P1-5 快照鉴权生产 fail-closed 与健康告警

- [x] 1.1 `src/lib/rankings/service.ts`：`isSnapshotAuthorized` 支持注入 `{env,host}`，未配置 `SNAPSHOT_TOKEN` 时按 `ALLOW_INSECURE_SNAPSHOT=1`、`NEXTJS_ENV === 'production'` 与非本地 Host 判定放行/拒绝（新增 reason `missing-config-production`）
- [x] 1.2 `src/app/api/snapshot/route.ts`：`missing-config-production` 返回 503（固定错误信息），其余鉴权失败维持 401；更新警告日志条件
- [x] 1.3 `service.ts` 导出 `getSecurityWarnings`；`src/app/api/health/route.ts` 200 响应新增 `warnings` 数组，未配置令牌时暴露只读告警且不泄漏令牌值
- [x] 1.4 `src/lib/rankings/service.test.ts` 补生产/本地/显式开关/已配置令牌正确与错误用例，以及健康告警 helper 用例

## 2. P1-6 限流、缓存上限与筛选参数边界

- [x] 2.1 新增 `src/lib/rate-limit.ts`：客户端 IP 提取、按 IP 固定窗口计数（120/分钟）、有界 IP 表、`enforceRateLimit` 返回 429 + `Retry-After`；`src/lib/rate-limit.test.ts` 覆盖触发 429、窗口重置、IP 头优先级与容量淘汰
- [x] 2.2 `src/app/api/rankings/route.ts` 在边缘缓存之前调用 `enforceRateLimit`
- [x] 2.3 `src/lib/cache/index.ts`：内存缓存 LRU 上限 256、命中刷新顺序、过期条目读取淘汰但保留本次 stale 兜底、写入清理过期并按 LRU 淘汰；导出 `MEMORY_CACHE_MAX_ENTRIES` / `getMemoryCacheSize`
- [x] 2.4 `src/lib/db/index.ts`：`writeHttpCache` 后按小时节流自动执行 `pruneHttpCache`，失败只告警；导出 `resetHttpCachePruneThrottle`
- [x] 2.5 `service.ts`：`language/topic/keyword` 长度 ≤64 与字符集校验，非法抛 `InvalidQueryError`；route 长度预校验同步 64
- [x] 2.6 `src/lib/cache/index.test.ts`（LRU 上限/淘汰/过期清理）、`src/lib/db/index.test.ts`（写路径自动过期淘汰）、`service.test.ts`（超长/非法字符被拒绝且不触上游）补测

## 3. P1-7 快照补全预算化

- [x] 3.1 `service.ts`：`EnrichmentResult` 增加 `skipped` 与 `budgetExhausted`；`enrichMissingMetadata` 默认上限 10、并发 3、时间预算 8 秒，支持注入 `concurrency/timeBudgetMs/now`，单请求按剩余预算超时
- [x] 3.2 `runSnapshot` 使用有界补全且保持「先写快照再补全」；`src/components/dashboard/types.ts` 的 `SnapshotResponse.enriched` 同步可选新字段
- [x] 3.3 `service.test.ts` 更新既有断言并补：请求数不超过上限、并发不超过配置、时间预算耗尽 `budgetExhausted=true/skipped` 正确、部分失败/超时仍使快照成功

## 4. 规格、文档与验证

- [x] 4.1 更新 `README.md`、`CLAUDE.md`、`docs/deploy-cloudflare-dashboard.md` 的鉴权 fail-closed、`ALLOW_INSECURE_SNAPSHOT`、health warnings、限流、缓存上限、补全预算说明
- [x] 4.2 运行 `vitest`、`npx tsc --noEmit -p .`、`openspec validate --all --strict`、`git diff --check`
- [x] 4.3 归档 change 到 `openspec/changes/archive/`，delta 并入 `openspec/specs/` 并再次 `openspec validate --all --strict`


## 新增测试摘要

实现阶段新增 25 例；评审后单元测试补充阶段再新增 21 例（路由级测试 12 例 + `service.test.ts` 5 例 + `rate-limit.test.ts` 2 例 + `db/index.test.ts` 2 例），并给 `vitest.config.ts` 补 `@/*` 路径别名以直接导入 `src/app/api/*/route.ts`。合计新增 46 例（基线 200 → 246）：

- `src/lib/rate-limit.test.ts`（新增 9 例）：客户端 IP 头优先级与缺省归并；窗口内放行、第 121 次返回 429 + `Retry-After` + 中文错误体；窗口重置；不同 IP 隔离；跟踪 IP 容量上限、满时先清过期窗口再淘汰最旧条目；`Retry-After` 向上取整与窗口边界重置。
- `src/lib/cache/index.test.ts`（新增 3 例）：内存缓存超过 256 条按 LRU 淘汰且命中刷新顺序；读取到过期条目时从容量淘汰并保留本次 stale 兜底；写入时清理过期条目。
- `src/lib/db/index.test.ts`（新增 3 例）：`writeHttpCache` 写路径按节流自动清理过期超过 7 天的行，保留期内过期行不删；超过一小时节流间隔后再次写入重新触发；自动清理失败只告警不影响缓存写入。
- `src/lib/rankings/service.test.ts`（新增 19 例 + 更新既有补全结果断言）：生产 + 非本地 Host 未配置令牌 fail-closed；本地 Host（含 `*.localhost`）/非生产运行时/`ALLOW_INSECURE_SNAPSHOT=1` 放行；畸形/伪造本地前缀 Host 保守拒绝；已配置令牌生产环境正确/错误令牌；`getSecurityWarnings` 未配置/已配置均不泄漏令牌；筛选参数超长/非法字符被拒绝且不触上游、历史同样拒绝、合法特殊字符与 64 字符边界通过；默认补全上限 10；并发上限与部分失败不使快照失败；时间预算耗尽 `skipped/budgetExhausted` 正确；单请求超出剩余预算计入 failed 且快照成功；重复 `fullName` 去重；`limit=0` 时全部计入 `skipped` 且不标记预算耗尽。
- `src/app/api/health/route.test.ts`（新增，路由级 3 例）：未配置令牌时 200 响应含 `SNAPSHOT_TOKEN_MISSING`；已配置时 `warnings` 为空且响应不含令牌值；数据库探测失败返回 503 且不返回 `warnings`。
- `src/app/api/rankings/route.test.ts`（新增，路由级 3 例）：第 121 次请求返回 429 + `Retry-After`，且不触达 service、不读写边缘缓存；筛选参数超过 64 字符返回 400 且不调用 service、不写缓存；service 抛 `InvalidQueryError` 映射为 400 且不写缓存。
- `src/app/api/snapshot/route.test.ts`（新增，路由级 6 例）：生产 + 非本地 Host 未配置令牌返回 503 且不执行快照；生产 + 本地 Host 放行并 warn 一次；`ALLOW_INSECURE_SNAPSHOT=1` 放行；已配置令牌缺失/错误返回 401、正确返回 200；跨站请求即使带正确令牌也最先返回 403；内部 Cron 透传 `window/universe/prune` 并清理缓存。

## 验证结果

- `PATH="$HOME/.local/opt/node24/bin:$PATH" npx vitest run`：16 files passed，246 tests passed（基线 200 + 新增 46，其中单测补充阶段 +21）
- `PATH="$HOME/.local/opt/node24/bin:$PATH" npx tsc --noEmit -p .`：通过
- `openspec validate --all --strict`：4 passed，0 failed（归档后复核）
- `git diff --check`：clean

## 文档收尾（评审观察核对）

- 已同步 `README.md`、`CLAUDE.md`、`docs/deploy-cloudflare-dashboard.md`、`.env.example`：`enriched` 字段补 `skipped/budgetExhausted`、`/api/snapshot` 生产 fail-closed 503 说明、限流/缓存上限/筛选字符集/补全预算语义、测试数量 16 文件 246 用例。
- 本地预览 Cron 说明已补充：`npm run preview` / `wrangler dev` 加载 `wrangler.jsonc` 的 `NEXTJS_ENV=production`，内部 Cron 请求指向 `https://github-pulse.internal`（非本地 Host；Host 缺失同样视为非本地），未配置 `SNAPSHOT_TOKEN` 时 `/api/snapshot` 会按生产 fail-closed 返回 503；本地验证需在 `.dev.vars` 配置 `SNAPSHOT_TOKEN` 或临时设置 `ALLOW_INSECURE_SNAPSHOT=1`。
- 评审非阻断观察（代码层，留待后续迭代，不在本次文档收尾范围）：生产判定仅看 `NEXTJS_ENV` 可兼看 `NODE_ENV`；畸形 Host 判定可进一步收紧；8 秒补全预算只包裹 `fetchRepoDetail` 未包 `upsertRepos`；`/api/repos` 详情接口后续可复用限流。
