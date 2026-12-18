# Proposal

## Why

只读评审发现四类 P1 数据正确性与前端一致性缺陷，会让历史名次、榜单排序和界面文案互相矛盾：

1. **快照名次口径与实时榜单不一致（P1-1）**：`runSnapshot` 写 `ranks` 时用空的快照历史计算增量（只认 Trending 官方增量），而实时 `getDashboardData` 会优先使用窗口内快照差值（以及追踪池预计算增量）。同一份数据下，实时榜单顺序与当日 `ranks` 顺序可能不同，导致后续 `rankDelta` 失真。
2. **同日重跑快照残留旧 `ranks` 行（P1-2）**：`recordSnapshots` 只做 upsert，当天候选池缩小（或内容变化）后，上一轮不在新榜里的仓库仍留在 `ranks` 表，污染历史视图与下一周期名次对比。
3. **历史 `new-repos` 使用「今天」作为锚点（P1-3）**：`buildRanking` 固定用 `daysAgo(窗口天数)`，查询历史日期时「窗口内新建」仍以当前日期为基准，而非所选快照日期。
4. **筛选态前端仍渲染「新上榜」（P1-8 / P2-17）**：后端在筛选时把 `rankDelta` 置为 `null`，但前端 `showRankDelta` 只判断历史视图/维度/窗口，表格把 `null` 统一渲染为「新上榜」，筛选后所有行都误显示为新上榜；`null` 同时承担「无历史排名」与「不适用」两种语义，需要显式区分。

## What Changes

- **统一排序口径**：实时榜单与快照写名次共用同一套「计算候选池增量」逻辑——读取窗口内已有快照，并把本次当前值作为当天快照点合并进历史（使写前计算等价于写后实时会看到的历史，不把本次写入当未来日期的基准）、按与实时一致的 `computeDelta` 优先级（快照差值 > Trending 官方增量 > 数据不足 > 追踪池预计算增量）生成 `delta`，再按同一排序规则生成 `ranks`；`universe=1` 时先刷新追踪池（覆盖当天 `delta_ranks`）再计算并写入当日 `ranks`，保证快照与实时读取同一版增量榜。
- **同名次重跑替换**：`recordSnapshots` 在同一批语句里先删除同日同窗口的旧 `ranks` 行，再写入本次行；`snapshots` 继续按主键幂等覆盖且不删除（共享历史，供所有窗口与增量计算使用）。
- **历史新建仓库锚点**：`buildRanking` 增加 `anchorDate` 参数，用 `shiftDate(anchorDate, -windowDays)` 作为 `createdAt` 下界；实时传 `todayUtc()`，历史传所选 `date`。
- **显式名次变化语义**：榜单响应新增必填布尔字段 `rankDeltaAvailable`，仅在实时、非 `all` 窗口、`star-delta` 维度且无任何筛选且传入历史名次时为 `true`。前端据此（并结合 `hasActiveFilters`）隐藏名次变化列，避免把不适用的 `null` 渲染成「新上榜」；`rankDeltaAvailable=true` 时 `null` 才表示「新上榜」。

## Capabilities

### New Capabilities

（无新增能力）

### Modified Capabilities

- `github-data/ingestion`：`持久化每日快照` 补充「同日同窗口重跑时整张 `ranks` 榜单先删后写、`snapshots` 保留」的语义与场景。
- `dashboard/rankings`：修改 `排名变化`（新增 `rankDeltaAvailable` 与筛选/历史不适用语义）；新增 `快照名次与实时榜单一致` 与 `新建仓库榜单的时间锚点` 两条 requirement。
- `dashboard/experience`：新增 `名次变化列的展示条件` requirement，明确筛选/历史/不适用状态不得显示「新上榜」。

## Impact

- 代码：`src/lib/rankings/build-ranking.ts`、`src/lib/rankings/service.ts`、`src/lib/db/index.ts`、`src/lib/utils.ts`、`src/lib/types.ts`、`src/components/dashboard/DashboardView.tsx`、`src/components/dashboard/RankingTable.tsx`、`src/components/dashboard/types.ts`。
- API：`GET /api/rankings` 响应新增必填 `rankDeltaAvailable: boolean`（前端对旧服务端做兼容回退）；其余字段形状不变。
- 数据：`ranks` 同一天同窗口重跑会整体替换，不再残留旧行；`snapshots` 不变。
- 测试：补充 `build-ranking.test.ts`（历史锚点、`rankDeltaAvailable`）、`db/index.test.ts`（同日重跑条目减少）、`service.test.ts`（实时与快照顺序一致、历史 `new-repos`）。
