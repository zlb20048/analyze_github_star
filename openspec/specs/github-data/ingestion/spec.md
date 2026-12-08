# github-data/ingestion Specification

## Purpose
定义 GitHub 热度数据的采集、标准化、缓存与历史快照能力，为榜单和图表提供可信、可降级的数据来源。

## Requirements

### Requirement: 采集 GitHub Trending 榜单

系统 SHALL 采集 `https://github.com/trending` 在 daily、weekly、monthly 三个时间窗口下的榜单，并从中提取仓库全名、描述、主语言、当前 star 数、fork 数以及该窗口内的新增 star 数。每条记录 MUST 标注数据来源为 `trending` 与其对应时间窗口。

#### Scenario: 正常采集周榜

- **WHEN** 采集器请求 `since=weekly` 的 Trending 页面且页面结构符合预期
- **THEN** 系统返回不少于 10 条仓库记录，每条包含 `fullName`、`starsDelta`、`language`、`currentStars`，且 `starsDelta` 大于 0

#### Scenario: 页面结构变更

- **WHEN** Trending 页面改版导致无法解析出任何仓库行
- **THEN** 系统返回空列表并记录一条包含页面 URL 与时间戳的解析错误，不抛出未捕获异常，且不影响 Search API 数据源

#### Scenario: 指定时间窗口

- **WHEN** 调用方请求 `window=monthly`
- **THEN** 系统只返回 monthly 榜单数据，且记录上的 `window` 字段为 `monthly`

### Requirement: 查询 GitHub 仓库快照

系统 SHALL 通过 GitHub Search API 获取仓库的当前快照字段，包括 `stargazers_count`、`forks_count`、`open_issues_count`、`language`、`topics`、`license`、`created_at`、`pushed_at`、`owner`，并统一转换为内部仓库模型。所有查询 MUST 带上 `per_page<=100` 与明确的 `sort`/`order`。

#### Scenario: 查询近期新建仓库

- **WHEN** 系统以 `created:>=<N 天前>`、`sort=stars` 查询新建仓库
- **THEN** 返回结果中的每个仓库 `createdAt` 均不早于指定日期，且按当前 star 数降序排列

#### Scenario: 按语言与 topic 过滤

- **WHEN** 查询参数包含 `language=Python` 与 `topic=llm`
- **THEN** 返回的每个仓库 `language` 为 `Python` 且 `topics` 包含 `llm`

#### Scenario: 触发限流

- **WHEN** GitHub API 返回 403 或 429（速率限制）
- **THEN** 系统不重试超过 1 次，返回缓存中的上次成功结果并标记 `stale=true`；若无缓存则返回带有可读错误码的失败结果

### Requirement: 持久化每日快照

系统 SHALL 按 UTC 自然日对已采集仓库做幂等快照存储，保存当日 star、fork、issue 数与在所属窗口榜单中的排名。同一仓库同一天重复写入 MUST 覆盖而非新增。

#### Scenario: 同日重复采集

- **WHEN** 同一仓库在同一天内被采集两次
- **THEN** 快照表中该仓库当天只有一条记录，且字段为最后一次采集的值

#### Scenario: 读取历史序列

- **WHEN** 请求某仓库最近 30 天的快照
- **THEN** 返回按日期升序排列的序列，缺失日期不出现在结果中且不补零

### Requirement: 计算时间窗口增量

当快照历史覆盖目标窗口时，系统 SHALL 用窗口内最新快照减去最早快照计算 star 增量；否则 MUST 将该仓库的增量标记为「数据不足」，并在可用时回退到 Trending 提供的官方增量。

#### Scenario: 历史充足

- **WHEN** 某仓库在 7 天前与今天都有快照
- **THEN** 七日增量等于今天 star 数减 7 天前 star 数，且 `deltaSource=snapshot`

#### Scenario: 冷启动

- **WHEN** 某仓库只有今天的快照
- **THEN** 返回的增量标记为不足，`deltaSource` 为 `insufficient`，界面不得将其当作 0 增量参与排序

### Requirement: 缓存与请求节流

系统 SHALL 对上游响应做带 TTL 的缓存（Trending 不超过 10 分钟，Search 结果不超过 6 小时），并在上游失败时优先返回未过期或已过期的上次成功数据。并发上游请求 MUST 控制在 4 个以内。

#### Scenario: 缓存命中

- **WHEN** 在 TTL 内重复请求同一榜单
- **THEN** 系统直接返回缓存结果，且不发起新的上游请求

#### Scenario: 上游失败但有旧数据

- **WHEN** 上游请求失败且存在已过期的缓存
- **THEN** 系统返回旧数据，附带 `stale=true` 与上次成功时间，界面据此展示提示
