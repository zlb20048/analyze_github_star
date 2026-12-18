# Tasks

## 1. P1-1 快照名次口径与实时榜单统一

- [x] 1.1 `src/lib/rankings/service.ts` 抽取共享的候选池增量计算（窗口内已有快照 + `computeDelta` + 追踪池预计算），`getDashboardData` 与 `runSnapshot` 共用
- [x] 1.2 `runSnapshot` 在写 `repos`/`snapshots`/`ranks` 之前读取窗口内已有快照并使用同一排序口径，同时把本次当前值作为当天快照点合并进历史（daily 仅有昨天一个点时写前写后等价）；本次写入不作为未来日期的基准
- [x] 1.3 `src/lib/rankings/service.test.ts` 补「同一数据下实时榜单顺序与当日 `ranks` 顺序一致」测试（快照差值优先于 Trending 官方增量）
- [x] 1.4 `runSnapshot` 在 `universe=1` 时先刷新追踪池再构建候选池/计算并写入 `ranks`；在途复用路径补刷新后重算覆盖当日 `ranks`
- [x] 1.5 `src/lib/rankings/service-consistency.test.ts` 用真实 SQLite 驱动补 daily 仅有昨天一个快照点（1→2 点）与 `universe=1` 刷新后快照/实时顺序、`deltaSource` 一致性测试

## 2. P1-2 同日重跑快照替换旧 ranks

- [x] 2.1 `src/lib/db/index.ts` 的 `recordSnapshots` 在同一批语句里先 `DELETE` 同日同窗口的旧 `ranks` 行再插入本次行；`entries` 为空时同样清理旧名次
- [x] 2.2 记录设计决策：`snapshots` 跨窗口共享且承载历史差值，不随 `ranks` 重跑删除
- [x] 2.3 `src/lib/db/index.test.ts` 补「同日重跑条目减少/为空时旧 ranks 被清除且不影响其他窗口与日期」数据库测试

## 3. P1-3 历史 new-repos 使用历史锚点

- [x] 3.1 `src/lib/utils.ts` 导出 `shiftDate(date, days)` 纯函数并附中文文档
- [x] 3.2 `src/lib/rankings/build-ranking.ts` 增加 `anchorDate` 入参，用 `shiftDate(anchorDate, -WINDOWS[window].days)` 作为 `createdAt` 下界；缺省回退 `todayUtc()`
- [x] 3.3 `src/lib/rankings/service.ts` 实时传 `todayUtc()`，历史查询传 `date`
- [x] 3.4 `src/lib/rankings/build-ranking.test.ts` 与 `service.test.ts` 补历史日期锚点单测（含边界日期）

## 4. P1-8 / P2-17 筛选态隐藏「新上榜」并显式化 null 语义

- [x] 4.1 `build-ranking.ts` / `types.ts` 增加 `rankDeltaAvailable: boolean` 并透传到 `DashboardData`
- [x] 4.2 `src/components/dashboard/types.ts` 同步类型（兼容旧服务端缺省）
- [x] 4.3 `DashboardView.tsx` 计算 `hasActiveFilters` 并结合 `rankDeltaAvailable` 决定 `showRankDelta`；筛选态隐藏列
- [x] 4.4 `RankingTable.tsx` 补充文档注释，明确列可见时 `null` 才表示「新上榜」
- [x] 4.5 补 `rankDeltaAvailable` 相关单测（筛选/历史/可用/不可用）

## 5. 规格、文档与验证

- [x] 5.1 更新 `CLAUDE.md`、`README.md` 中关于快照名次口径、同日替换、`rankDeltaAvailable` 与历史 new-repos 的说明
- [x] 5.2 运行 `vitest`、`npx tsc --noEmit -p .`、`openspec validate --all --strict`、`git diff --check`
- [x] 5.3 按 archive 流程归档 change，delta 并入 `openspec/specs/` 对应根 spec

## 单元测试环节补充记录

- `src/lib/rankings/service-consistency.test.ts`（新增，真实 SQLite 内存驱动，4 例）：
  - `daily 窗口仅有昨天一个快照点时，写入 ranks 的顺序与实时榜单及 deltaSource 一致`
  - `universe=1 时先刷新追踪池再写 ranks，快照顺序与随后实时榜单一致`
  - `复用在途普通快照时，带 universe 的调用补刷新后重排并覆盖当日 ranks，与实时榜单一致`（单元测试环节补充）
  - `候选池超过 100 个仓库时仅持久化前 100 名，实时前 50 顺序与 ranks 一致`（单元测试环节补充）
- 其余新增/补充用例（本次改动）：
  - `src/components/dashboard/rank-column.test.ts`（新增，7 例）：`shouldShowRankDelta` 实时/筛选/服务端 `false`/历史/旧服务端缺省回退 5 例，以及切换参数旧数据防护 2 例（非 `star-delta` 维度或 `all` 窗口隐藏；响应所属窗口/维度与当前请求不一致时隐藏）
  - `src/lib/db/index.test.ts`（2 例）：同日同窗口重跑条目减少时清除旧 `ranks` 且不影响其他窗口/日期；空榜单清空旧 `ranks` 且不删除 `snapshots`
  - `src/lib/rankings/build-ranking.test.ts`：`anchorDate` 历史锚点（weekly 边界日期、monthly 30 天平移）与 `rankDeltaAvailable`（提供历史名次为 `true`；筛选/未传历史/非 `star-delta`/`all` 为 `false`）
  - `src/lib/rankings/service.test.ts`：`rankDeltaAvailable`（筛选与历史恒 `false`）、历史 `new-repos` 以所选快照日期为锚点、同一数据下实时榜单顺序与当日 `ranks` 一致、`universe=1` 先刷新追踪池再写 `ranks` 时序
- 单元测试环节补充 2 例后，vitest 共 12 个测试文件 / 200 用例全部通过。

## 验证结果

- `PATH=/home/liuzixiang/.local/opt/node24/bin:$PATH npx vitest run`：12 files passed，200 tests passed
- `PATH=/home/liuzixiang/.local/opt/node24/bin:$PATH npx tsc --noEmit -p .`：通过
- `openspec validate --all --strict`：4 passed，0 failed（dashboard/experience、dashboard/rankings、dashboard/visualizations、github-data/ingestion）
- `git diff --check`：clean
