# dashboard/rankings 增量规格：候选池来源与全站增量口径

## ADDED Requirements

### Requirement: 候选池来源

`star-delta` 维度的候选池 SHALL 由三部分合并而成：Trending 榜单（各窗口）、窗口内新建仓库的 Search 结果，以及最近一次追踪池增量榜（`delta_ranks`）。合并 MUST 在语言、主题、关键词筛选之前完成，使筛选对三类来源一致生效。同一仓库同时出现在多个来源时 MUST 采用 star 更实时、增量更精确的那一条：Trending 条目优先于追踪池条目，追踪池条目优先于「仅元数据」的候选。

#### Scenario: 老仓库暴涨进入榜单

- **WHEN** 某仓库三年前创建、不在 Trending、也不满足 `created:>=7天前`，但它在追踪池增量榜中 weekly 增量为正且排名靠前
- **THEN** 请求 `window=weekly` 时该仓库出现在榜单中，`deltaSource` 为 `snapshot`

#### Scenario: 追踪池条目参与筛选

- **WHEN** 用户设置 `language=Rust`，某追踪池条目主语言为 Go
- **THEN** 该条目不出现在结果中，聚合统计同样不计入

#### Scenario: 与 Trending 重叠

- **WHEN** 某仓库同时出现在 Trending 与追踪池增量榜
- **THEN** 系统保留 Trending 条目的 `delta` 与 `deltaSource=trending`，不采用预计算增量

### Requirement: 全站增量的新鲜度

追踪池增量榜 MUST 只在计算日期不早于「昨天」时参与合并。数据更早时 MUST 视为过期并忽略，回落为原有候选池行为，同时记录一条警告，避免把陈旧增量当作当前增量展示。

#### Scenario: 增量榜为昨天的

- **WHEN** `delta_ranks` 最新日期为昨天
- **THEN** 增量榜条目照常参与合并，响应中的 `sources` 与 `deltaSources` 统计如实反映 `snapshot` 来源

#### Scenario: 增量榜都已过期

- **WHEN** `delta_ranks` 最新日期早于昨天
- **THEN** 不合并任何追踪池条目，仪表盘照常返回原有候选池结果，不报错

#### Scenario: 读取增量榜失败

- **WHEN** 读取 `delta_ranks` 抛出异常
- **THEN** 记录警告并继续返回原有候选池结果，`degraded` 语义不受影响
