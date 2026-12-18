# dashboard/rankings 增量规格：名次口径、历史锚点与 rankDelta 适用性

## MODIFIED Requirements

### Requirement: 排名变化

对于 `star-delta` 维度，当处于实时视图、非 `all` 窗口、没有任何筛选条件且存在上一周期同口径排名查询时，系统 SHALL 返回 `rankDelta`（正数表示上升）；无历史排名时 MUST 返回 `null` 而不是 0。响应 MUST 显式返回 `rankDeltaAvailable` 布尔值：仅当实时、非 `all` 窗口、`star-delta` 维度、无任何筛选且读取了历史名次时为 `true`；其余情况（筛选生效、历史日期查询、`all` 窗口、其他维度）MUST 为 `false`，且每条仓库的 `rankDelta` MUST 为 `null`。

#### Scenario: 有历史排名

- **WHEN** 某仓库本周排名第 10，上周排名第 14
- **THEN** 该仓库 `rankDelta=4`，响应 `rankDeltaAvailable=true`

#### Scenario: 无历史排名

- **WHEN** 某仓库首次进入榜单且名次变化适用
- **THEN** 该仓库 `rankDelta` 为 `null`，界面显示「新上榜」

#### Scenario: 筛选生效

- **WHEN** 请求包含 `language`、`topic` 或 `keyword` 中任一筛选条件
- **THEN** 响应 `rankDeltaAvailable=false`，每条仓库 `rankDelta` 为 `null`，界面不得将该 `null` 显示为「新上榜」

#### Scenario: 历史日期查询

- **WHEN** 请求带 `date` 查询历史快照
- **THEN** 响应 `rankDeltaAvailable=false`，每条仓库 `rankDelta` 为 `null`

### Requirement: 历史日期查询

系统 SHALL 支持通过 `date=YYYY-MM-DD` 查询该 UTC 自然日已落库的榜单快照，并在响应中回显 `snapshotDate` 与 `historical=true`。历史查询下每条仓库的 star/fork/issue 与名次 MUST 取自该日快照，`delta` MUST 为 `null` 且 `deltaSource` MUST 为 `insufficient`，响应 `rankDeltaAvailable` MUST 为 `false` 且每条 `rankDelta` MUST 为 `null`。维度、筛选与 `limit` MUST 继续可用；`star-delta` 维度在历史视图因没有增量基准而按当日 `star` 数降序排列（其最终名次语义待后续变更裁决）。历史视图下 `all` 窗口的可用性由后续变更明确（计划改为隐藏/禁用并返回明确错误），本规格暂不改变既有实现。

#### Scenario: 查询已落库日期

- **WHEN** 请求 `date=2026-12-09&window=weekly`
- **THEN** 返回该日周榜的仓库与名次，`snapshotDate=2026-12-09`、`historical=true`，每条 `delta` 为 `null`

#### Scenario: 日期无快照

- **WHEN** 请求一个从未采集的日期
- **THEN** 系统返回 404 与「该日期没有快照」的可读错误

#### Scenario: 历史模式下的维度与筛选

- **WHEN** 请求 `date=2026-12-09&window=weekly&dimension=language&language=Python`
- **THEN** 语言聚合只统计该日周榜且主语言为 Python 的仓库，`star-delta` 维度按当日 star 数降序

#### Scenario: 非法或未来日期

- **WHEN** 请求 `date=2026-13-40` 或一个未来日期
- **THEN** 系统返回 400，并说明合法格式与范围

#### Scenario: 不传日期

- **WHEN** 请求未包含 `date`
- **THEN** 响应不含历史标识，`delta` 按实时口径计算，与变更前一致

## ADDED Requirements

### Requirement: 快照名次与实时榜单一致

系统写入某日某窗口的 `ranks` 名次时，MUST 使用与实时榜单相同的增量计算与排序口径：在写入前读取窗口内已有快照，并把本次候选池的当前 star/fork/issue 值作为当天快照点合并进历史（若历史中已有同日点则用当前值替换），使写前计算与写入后实时查询会读到的历史等价；按「覆盖窗口的快照差值优先于 Trending 官方增量，追踪池条目使用预计算增量，都没有时增量缺失排最后」的规则计算 `delta`，再按 `star-delta` 榜单相同的排序规则（增量降序、当前 star 降序、全名升序）生成名次。本次快照写入 MUST NOT 被当作未来日期的历史基准。带 `universe=1` 的快照 MUST 先刷新追踪池（覆盖当天 `delta_ranks`）再构建候选池并写入当日名次，或等价地在刷新后重算覆盖当日名次，保证快照名次与随后实时榜单读取同一版增量榜。

#### Scenario: 同一数据下实时榜单与当日名次一致

- **WHEN** 某仓库窗口内已有覆盖窗口的快照差值高于另一仓库的 Trending 官方增量
- **THEN** 写入快照时该仓库排在前面，与随后实时榜单 `star-delta` 顺序一致

#### Scenario: 无快照时回退 Trending 增量

- **WHEN** 窗口内快照历史不足以覆盖窗口且两者都有 Trending 官方增量
- **THEN** 快照名次按 Trending 官方增量排序，与实时榜单一致

#### Scenario: daily 窗口仅有昨天一个快照点

- **WHEN** 写快照前某仓库只有昨天一个快照点（`history.length=1`），本次快照写入今天后实时查询会看到昨天与今天两个点
- **THEN** 写 `ranks` 时把今天的当前值作为当天点纳入计算，使用快照差值而不是回退 Trending 增量，写入的 ranks 顺序与随后实时榜单顺序、`deltaSource` 一致

#### Scenario: 带追踪池刷新时的时序

- **WHEN** `universe=1` 刷新覆盖了当天 `delta_ranks`，使新仓库进入或旧仓库掉出增量榜
- **THEN** 当日 `ranks` 基于刷新后的增量榜计算，与随后实时榜单的候选集合和顺序一致

### Requirement: 新建仓库榜单的时间锚点

`new-repos` 维度计算「窗口内新建」时，MUST 以查询锚点日期减去窗口天数作为 `createdAt` 下界（包含下界当天）。实时查询的锚点 MUST 为当前 UTC 日期；历史日期查询的锚点 MUST 为请求的 `date` 而不是当前日期；`all` 窗口仍不产生新建仓库语义。

#### Scenario: 实时查询锚定今天

- **WHEN** 实时查询 `dimension=new-repos&window=weekly`
- **THEN** 只包含 `createdAt` 不早于「今天（UTC）- 7 天」的仓库

#### Scenario: 历史查询锚定历史日期

- **WHEN** 查询 `date=2026-01-10&dimension=new-repos&window=weekly`
- **THEN** 只包含 `createdAt` 不早于 `2026-01-03` 的仓库，不包含仅相对今天在 7 天内、但早于 `2026-01-03` 创建的仓库
