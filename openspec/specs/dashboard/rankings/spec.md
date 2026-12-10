# dashboard/rankings Specification

## Purpose
定义仪表盘榜单的查询语义：支持哪些时间窗口与排行维度、如何筛选与排序，以及在数据不足时如何保持排序可信。

## Requirements

### Requirement: 支持的时间窗口

系统 SHALL 支持 `daily`、`weekly`、`monthly`、`all` 四种时间窗口。系统 MUST 为每种窗口返回对应的增量口径并在响应中回显 `window` 与 `windowLabel`。

#### Scenario: 默认窗口

- **WHEN** 请求榜单未指定窗口
- **THEN** 系统使用 `weekly`，并在响应中回显 `window=weekly`

#### Scenario: 非法窗口

- **WHEN** 请求 `window=quarterly`
- **THEN** 系统返回 400 与可读错误信息，列出合法窗口值

### Requirement: 榜单维度

系统 SHALL 支持以下排行维度：`star-delta`（窗口内 star 增量）、`new-repos`（窗口内新建仓库按当前 star 排序）、`language`（按语言聚合的增量与仓库数）、`topic`（按 topic 聚合）、`owner`（按组织/作者聚合）。

#### Scenario: star 增量榜

- **WHEN** 请求维度为 `star-delta`
- **THEN** 返回按窗口增量降序排列的仓库列表，每条包含 `fullName`、`owner`、`language`、`delta`、`currentStars`、`deltaSource`

#### Scenario: 语言聚合榜

- **WHEN** 请求维度为 `language`
- **THEN** 返回每种语言的总增量、仓库数、平均增量，并按总增量降序排列

#### Scenario: 新建仓库榜

- **WHEN** 请求维度为 `new-repos` 且窗口为 `monthly`
- **THEN** 只包含 `createdAt` 在 30 天内的仓库，并按当前 star 数降序排列

### Requirement: 筛选条件

榜单查询 SHALL 支持 `language`、`topic`、`keyword` 三个可选筛选条件，多个条件之间为 AND 关系。`keyword` MUST 对仓库全名与描述做不区分大小写的包含匹配。

#### Scenario: 组合筛选

- **WHEN** 请求同时包含 `language=Rust` 与 `keyword=agent`
- **THEN** 返回的每个仓库主语言为 Rust，且全名或描述包含 `agent`

#### Scenario: 无匹配结果

- **WHEN** 筛选条件没有匹配到任何仓库
- **THEN** 系统返回空数组与 `total=0`，而不是报错

### Requirement: 排序与并列处理

系统 SHALL 按主指标降序排序；主指标相同时 MUST 依次按当前 star 数降序、仓库全名升序决定顺序，保证结果稳定可复现。

#### Scenario: 增量并列

- **WHEN** 两个仓库窗口增量相同
- **THEN** 当前 star 更高的排在前面；若仍相同则按 `fullName` 字典序升序

### Requirement: 结果数量限制

榜单 SHALL 支持 `limit` 参数，默认 20，允许范围 1 到 50。响应 MUST 同时返回 `total`（筛选后的总数）与 `items`（截断后的列表）。

#### Scenario: 超出上限

- **WHEN** 请求 `limit=200`
- **THEN** 系统将其收敛为 50，并在响应中回显实际使用的 `limit=50`

### Requirement: 排名变化

对于 `star-delta` 维度，当存在前一窗口的同口径排名时，系统 SHALL 返回 `rankDelta`（正数表示上升）；无历史排名时 MUST 返回 `null` 而不是 0。

#### Scenario: 有历史排名

- **WHEN** 某仓库本周排名第 10，上周排名第 14
- **THEN** 该仓库 `rankDelta=4`

#### Scenario: 无历史排名

- **WHEN** 某仓库首次进入榜单
- **THEN** 该仓库 `rankDelta` 为 `null`，界面显示「新上榜」

### Requirement: 历史日期查询

系统 SHALL 支持通过 `date=YYYY-MM-DD` 查询该 UTC 自然日已落库的榜单快照，并在响应中回显 `snapshotDate` 与 `historical=true`。历史查询下每条仓库的 star/fork/issue 与名次 MUST 取自该日快照，`delta` MUST 为 `null` 且 `deltaSource` MUST 为 `insufficient`。维度、筛选与 `limit` MUST 继续可用，规则与实时查询一致。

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

### Requirement: 可用快照日期

系统 SHALL 提供可用快照日期列表，供界面选择历史快照。

- 列表 MUST 按日期降序返回，最多 90 个日期。
- 列表 SHOULD 只包含至少存在一条榜单记录（`ranks`）的日期，避免出现选了却查不到数据的日期。
- 列表 MUST 在无任何快照时返回空数组而不是错误。

#### Scenario: 存在历史

- **WHEN** 数据库已有 3 天快照
- **THEN** 列表返回这 3 个日期，按降序排列，且首项为最近一次快照日期

#### Scenario: 冷启动

- **WHEN** 数据库没有任何快照
- **THEN** 接口返回 200 与空数组 `{"dates": []}`，界面不显示历史入口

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
