# Design

## Context

- 榜单数据组装在 `src/lib/rankings/service.ts`：实时路径 `getDashboardData` 读取窗口快照历史后调用 `computeDelta`，再交给纯函数 `buildRanking` 排序；快照路径 `runSnapshot` 也调用 `buildRanking` 的 `sortRanked`，但传入的是空历史。
- `src/lib/db/index.ts` 的 `recordSnapshots` 用逐行 upsert 写 `snapshots` 与 `ranks`；`runBatched` 每 50 条语句分块，单块内由驱动 `batch()` 保证原子。
- 前端 `DashboardView` 已有 `hasActiveFilters(filters)`，但 `showRankDelta` 未使用它；`RankingTable` 的 `RankDeltaBadge` 把 `rankDelta === null` 一律显示为「新上榜」。
- 历史查询 `getHistoricalDashboardData` 复用 `buildRanking`，目前未传日期，导致窗口内新建过滤仍以今天为锚点。

## Goals / Non-Goals

**Goals:**

- 同一份候选池与快照历史下，实时榜单顺序与当日写入的 `ranks` 顺序一致，使 `rankDelta` 可信。
- 同日同窗口重跑快照后，`ranks` 只包含本次榜单的仓库。
- 历史视图的 `new-repos` 以所选快照日期为锚点计算窗口。
- 明确区分 `rankDelta` 的「无历史排名（新上榜）」与「不适用（筛选/历史/非增量维度）」。
- 覆盖四类缺陷的单元/数据库测试，并保持现有 API 兼容性说明。

**Non-Goals:**

- 不改变 `snapshots` 的保留策略与删除语义（只评估并说明为何不删）。
- 不改动 `delta_ranks` 全站预计算逻辑与刷新频率。
- 不做历史 `repos` 元数据的版本化（仍为当前值，接受既有时间错配）。
- 不改变实时榜单的增量优先级规则（快照差值 > Trending 官方增量 > 数据不足）。

## Decisions

### 1. 抽取共享的候选池排名计算，实时与快照共用（P1-1）

在 `service.ts` 中抽出内部函数 `rankPoolRepos(pool, window, options)`：按窗口取 `historyDays`，排除追踪池预计算条目后批量读取 `getSnapshotHistories`，逐仓库按 `precomputed → snapshot delta` 的分支计算 `delta` / `deltaSource`，并保留 `trendRank`。`getDashboardData` 与 `runSnapshot` 都调用它。

- `runSnapshot` 在 `upsertRepos` / `recordSnapshots` **之前**调用，并通过 `includeCurrentSnapshot=true` 把候选池的当前 star/fork/issue 作为当天快照点合并进历史（若历史已有同日点则用当前值替换）：daily 窗口仅有昨天一个点时，写前计算因此与写入后实时读取 `[昨天, 今天]` 得到相同的快照差值与 `deltaSource`（P1-1 闭环）；本次写入不会被当作未来日期的基准。
- 带 `universe=1` 时先 `refreshUniverse`（覆盖当天 `delta_ranks` 并补写追踪池元数据/快照），再 `loadRepoPool`、`rankPoolRepos` 并写入 `ranks`：快照与随后实时榜单读取同一版增量榜与同一候选集合；在途普通快照被带 universe 的请求复用时，补刷新后用原候选池重新合并最新增量榜并重算覆盖当日 `ranks`（不重新抓取上游）。
- 追踪池条目与实时保持一致：使用预计算增量并标记 `deltaSource='snapshot'`，不再退化成只看 Trending。
- 未覆盖窗口时回退到 Trending 官方增量的规则保持不变，因此首次冷启动仍可排序。

### 2. `recordSnapshots` 先删后写同窗口 `ranks`（P1-2）

把 `DELETE FROM ranks WHERE date = ? AND window = ?` 作为 `runBatched` 语句序列的第一条，随后再插入本次全部 `ranks` 行；删除与插入在同一次调用、同一批语句序列内完成，单块内由 `batch()` 原子执行。即使本次 `entries` 为空也要执行删除，避免空榜残留旧名次。

`snapshots` **不删除**：它按 `(full_name, date)` 是跨窗口共享的当日事实，增量计算（`computeDelta`）、追踪池预计算与历史榜单 join 都依赖它；删除会破坏其他窗口与后续日期的历史差值。`ranks` 则只是某一 `(date, window)` 的完整名次快照，重跑语义是「替换整张榜」。

### 3. `buildRanking` 增加 `anchorDate`，窗口下界用 `shiftDate`（P1-3）

在 `utils.ts` 导出纯函数 `shiftDate(date, days)`（UTC 平移，非法日期原样返回）。`BuildRankingInput` 增加 `anchorDate?: string`，缺省为 `todayUtc()` 以兼容直接调用；非 `all` 窗口用 `shiftDate(anchorDate, -WINDOWS[window].days)` 作为 `createdAt` 下界，仍保持「日期 ≥ 下界」的包含语义。

- 实时路径传 `todayUtc()`（等价于原 `daysAgo` 行为）。
- 历史路径传所选 `date`，使 `new-repos` 与快照日期对齐。

### 4. 新增 `rankDeltaAvailable` 显式表达 `null` 语义（P1-8 / P2-17）

`buildRanking` 计算 `rankDeltaAvailable = previousRanks !== null && needsRankDelta(dimension, window, hasAnyFilter)` 并放入 `RankingResult` / `DashboardData`。含义：

- `true`：本次确实按全局榜单名次计算了 `rankDelta`，此时 `rankDelta === null` 表示该仓库上一周期不在榜（「新上榜」）。
- `false`：名次变化不适用（筛选生效、历史视图、`all` 窗口、非 `star-delta` 维度或未读取历史名次），此时 `null` 不是「新上榜」。

历史路径 `previousRanks` 恒为 `null`，自然得到 `false`。前端 `DashboardView` 的 `showRankDelta` 改为：非历史视图、无筛选，并优先采用响应中的 `rankDeltaAvailable`（旧服务端缺省时回退到原有「star-delta + 非 all」判断）。`RankingTable` 只在 `showRankDelta=true` 时渲染该列，因此筛选态整列隐藏，不再把 `null` 渲染成「新上榜」。

## Risks / Trade-offs

- 快照写入前多了一次窗口内快照历史批量查询，增加一次 D1 往返；与实时首屏路径相同量级，且换来名次口径一致，可接受。
- `recordSnapshots` 的删除与插入跨 `runBatched` 分块时并非整体原子（单次最多 201 条语句，按 50 条分块）：中途某批失败时，DELETE 与已执行批次已生效，当日 `ranks` 会停留在部分行、`snapshots` 可能只写入部分仓库；重跑同一日会再次删除并 upsert 全部行，最终幂等收敛。失败到重试之间历史视图/`rankDelta` 可能读到不完整名次，已在代码注释与规格中说明。
- 历史 `new-repos` 仍使用 `repos` 表当前 `createdAt`，只修正窗口锚点，不解决元数据时间错配（既有已接受折中）。
- `rankDeltaAvailable` 是新增必填字段，旧客户端会忽略它；前端类型对缺省做了兼容回退，旧服务端部署时保持原行为。
