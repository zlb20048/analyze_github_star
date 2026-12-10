# Proposal

## Why

线上榜单的候选池只有两条来源：Trending 页面（每窗口约 25 条）和「窗口内新建」的 Search 结果（`created:>=N天前`，50 条）。这带来一个结构性盲区：

- **老仓库暴涨永远进不了榜**。一个三年前创建的仓库这周涨了两万 star，它既不在 Trending（Trending 只覆盖 24h/7d/30d 的新增热度页），也不满足 `created:>=7天前`，因此在「最近一周 star 最多」这个最核心的维度上完全不可见。
- **增量口径依赖上游**。除 Trending 提供的官方增量外，其余增量都要靠本地快照，而本地快照只覆盖候选池里的仓库——池子越小，能算出增量的人越少。线上实测 weekly 前 50 条里 17 条 `deltaSource=trending`、32 条 `insufficient`，只有快照覆盖窗口的少数几条是真正的本地差值。
- **数据资产在浪费**：`snapshots` 表已经按天存量，但没有任何机制主动扩大被追踪的仓库集合。

## What Changes

- **每日追踪池（universe）**：快照任务增加一次「追踪池刷新」——用 Search 取 star 最高的 1000 个仓库（10 页 × 100，`stars:>5000` 按 star 降序），upsert 元数据并按当天日期写入 `snapshots`。仅在 Cron 的 daily 窗口执行，一天最多一次；`POST /api/snapshot?universe=1` 可手动触发。
- **增量预计算表**：追踪池写入后，用已有快照计算 daily/weekly/monthly 三个窗口的「全站 star 增量」，把每个窗口的前 200 名写入新表 `delta_ranks(date, window, full_name, delta)`。请求路径只读这张小表，不做全表扫描。
- **候选池合并**：`getDashboardData` 在原有池子上并入最近一次（不早于昨天）的增量榜条目，这些条目的 `delta` 与 `deltaSource='snapshot'` 直接来自预计算表，不再依赖 `getSnapshotHistories`。
- **口径优先级保持可解释**：预计算增量属于「快照差值」，优先级与现有规则一致——覆盖窗口的快照差 > Trending 官方增量 > 数据不足。
- **降级与配额**：追踪池刷新失败只记录日志，不影响快照成功语义，也不影响仪表盘；增量榜缺失或过期时，候选池自动退回当前行为。

**非目标**：不引入第三方 star 历史 API；不做仓库级实时订阅；不改变 `ranks` 表与历史榜单视图的语义。

## Capabilities

### New Capabilities

（无新增能力）

### Modified Capabilities

- `github-data/ingestion`：新增「每日追踪池快照与增量预计算」需求（抓取范围、频率、失败降级、保留期）。
- `dashboard/rankings`：修改候选池来源与增量口径，明确「全站增量」的取值与新鲜度约束。
- `dashboard/experience`：增量口径提示条补充「追踪池增量最多每日更新一次」的说明。

## Impact

- 代码：`src/lib/db/driver.ts`（新表）、`src/lib/db/index.ts`（读写增量榜、追踪池仓库读取、保留期清理）、`src/lib/github/search.ts`（分页取 top repos）、新增 `src/lib/rankings/universe.ts`（追踪池刷新与预计算编排）、`src/lib/rankings/service.ts`（候选池合并、快照结果新增字段）、`src/app/api/snapshot/route.ts`（`universe=1`）、`worker.ts`（daily 窗口带 `universe=1`）、前端提示条文案。
- 数据：`snapshots` 每日新增约 1000 行（一年约 36 万行），新增 `delta_ranks` 每日最多 600 行；D1 免费额度内。追踪池仓库保留 120 天快照，`delta_ranks` 保留 14 天。
- 配额：每日新增 10 次 Search 请求（追踪池分页），远低于认证态 30 次/分钟的 Search 限额；无 Token 时 10 次/分钟会打满，因此追踪池刷新在未配置 `GITHUB_TOKEN` 时只取前 3 页并记录警告。
