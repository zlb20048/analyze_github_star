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
