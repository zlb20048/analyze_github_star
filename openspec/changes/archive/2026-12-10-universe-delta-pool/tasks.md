# Tasks

## 1. 数据层（`src/lib/db`）

- [x] 1.1 `driver.ts`：`SCHEMA_SQL` 增加 `delta_ranks(date, window, full_name, delta, stars, PRIMARY KEY(date, window, full_name))` 与按 `(date, window)` 的索引
- [x] 1.2 `index.ts`：`replaceDeltaRanks(date, window, rows)`——同一 `(date, window)` 先删后批量插入，保证重算幂等
- [x] 1.3 `index.ts`：`getLatestDeltaRanks(window, limit)`——取 `MAX(date)` 对应窗口前 N 行（含 `date` 返回值供新鲜度判断）
- [x] 1.4 `index.ts`：`computeUniverseDeltas(date, window, windowDays, limit)`——按 design.md 的 SQL 计算窗口内正增量前 N 名
- [x] 1.5 `index.ts`：`pruneDeltaRanks(retentionDays)` 与 `pruneUniverseSnapshots(fullNames, retentionDays)`（后续 P2-6 已改为按 `universe_members` 历史成员清理并保护同日 `ranks` 快照，签名为 `pruneUniverseSnapshots(retentionDays)`）
- [x] 1.6 `index.ts`：`getUniverseRefreshedAt()` / `markUniverseRefreshed(date)`——用 `http_cache` 存「今日已刷新」标记，实现同日跳过
- [x] 1.7 `index.ts`：`getReposByFullNames()` 复用现有 `getRepos`，确认批量上限与 `chunkValues` 一致（≤90 一批，`MAX_PARAMS_PER_QUERY = 90`；勘误：原记录的 ≤500 与实现不符）

## 2. 采集层（`src/lib/github/search.ts`）

- [x] 2.1 新增 `fetchTopStarsRepos(pages)`：`q=stars:>5000`、`sort=stars`、`order=desc`、`per_page=100`，逐页串行请求
- [x] 2.2 单页失败保留已取到的结果并记录警告；全部失败抛出可识别的错误
- [x] 2.3 无 `GITHUB_TOKEN` 时把 `pages` 收敛到 3，并记录一次警告
- [x] 2.4 结果按 `fullName` 去重（同分页边界可能重复）

## 3. 编排层（新增 `src/lib/rankings/universe.ts`）

- [x] 3.1 `refreshUniverse(options)`：同日已刷新则直接返回上次摘要；否则抓取 → `upsertRepos` → `recordUniverseSnapshots`（仅写追踪池快照，不写 `ranks`；后续 P2-6 追加 `recordUniverseMembers`）→ 三窗口预计算 → 写 `delta_ranks` → 清理保留期数据（勘误：原记录的 `recordSnapshots` 与实现不符）
- [x] 3.2 返回 `UniverseResult { ok, requested, fetched, pages, deltaRanks, error? }`，任何失败只填 `error` 不抛出
- [x] 3.3 导出 `UNIVERSE_PAGES`（10）、`UNIVERSE_PAGES_NO_TOKEN`（3）、`UNIVERSE_TOP_N`（200）等常量并附中文注释

## 4. 服务层（`src/lib/rankings/service.ts`）

- [x] 4.1 `loadRepoPool` 增加「合并追踪池条目」步骤：读 `getLatestDeltaRanks`，新鲜度不足则跳过并 warn
- [x] 4.2 追踪池条目用 `getRepos` 补元数据，`delta` 取预计算值，`deltaSource='snapshot'`，不覆盖已存在的 Trending / Search 条目
- [x] 4.3 `RepoPool` 增加 `universeCount`（合并进来的追踪池条目数，仅内部计数，不直接透出）；响应透出的是布尔字段 `universeTracked`（见 4.5），供前端提示条判断（勘误：原记录称透出 `universeCount` 与实现不符）
- [x] 4.4 `runSnapshot` 在原有流程后调用 `refreshUniverse`（仅当参数要求），结果放入 `SnapshotResult.universe`
- [x] 4.5 `DashboardData` 类型新增 `universeTracked: boolean`（本次榜单是否包含追踪池条目）

## 5. 接口与定时任务

- [x] 5.1 `POST /api/snapshot` 支持 `universe=1`（查询串或 JSON 体，查询串优先），响应含 `universe` 字段
- [x] 5.2 `worker.ts`：daily 窗口的 Cron 请求追加 `universe=1`，weekly/monthly 不追加
- [x] 5.3 `scripts/snapshot.ts` 支持 `--universe` 开关
- [x] 5.4 `/api/health` 增加 `deltaRanks: { latestDate, rows }` 便于运维确认预计算是否在跑

## 6. 前端

- [x] 6.1 `DashboardView` 读 `universeTracked`，在增量口径提示条追加「部分增量来自每日快照追踪池，最多每天更新一次」
- [x] 6.2 `types.ts` 的 `RankingsResponse` 增加可选 `universeTracked`
- [x] 6.3 确认 `deltaSource='snapshot'` 的行在表格中不显示「官方」徽标（仅 trending 显示），无需新增徽标

## 7. 测试与文档

- [x] 7.1 `src/lib/db/index.test.ts`：增量预计算四条（覆盖窗口、只取正增量、掉出追踪池排除、幂等重算）
- [x] 7.2 `src/lib/github/search.test.ts`：`fetchTopStarsRepos` 页数收敛、单页失败降级、去重
- [x] 7.3 `src/lib/rankings/universe.test.ts`：同日跳过、失败不抛出、摘要字段
- [x] 7.4 `src/lib/rankings/service.test.ts`：追踪池条目合并且不与 Trending 冲突、过期增量榜被忽略、读表失败降级
- [x] 7.5 e2e：`/api/snapshot?universe=1` 后接口返回 `universe.ok` 字段，页面不报错
- [x] 7.6 更新 `CLAUDE.md`（新增表与数据流、追踪池配额约束）、`README.md`（特性与快照参数）
- [x] 7.7 `npx tsc --noEmit -p .`、`npx vitest run`、`npx playwright test` 全绿；隔离 Worker 用 `wrangler dev --test-scheduled` 验证 Cron 带 `universe=1` 后 `delta_ranks` 有数据


---

> 勘误（2026-12-18，P2-10 质量收口）：上表已在原文行内标注三处与最终实现不符的历史记录——1.7 `chunkValues` 分块上限为 90（`MAX_PARAMS_PER_QUERY = 90`）而非 500；3.1 追踪池只调用 `recordUniverseSnapshots`（不写 `ranks`），P2-6 后另写 `recordUniverseMembers`；4.3 `universeCount` 仅保留为内部计数，API 响应透出 `universeTracked`。其余归档 tasks（github-pulse-dashboard / snapshot-guard-and-history / p1-data-correctness / p1-history-all / p1-security-stability）经与本轮实现核对无字段/数量漂移；p1-security-stability 中「留待后续迭代」的观察项已在本次 P2 收口中处理（见 `2026-12-18-p2-quality-cleanup`）。
