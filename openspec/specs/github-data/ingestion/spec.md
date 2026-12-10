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

### Requirement: 快照写入鉴权

系统 SHALL 要求触发快照写入的调用方携带共享密钥，密钥通过环境变量 `SNAPSHOT_TOKEN` 配置。

- 跨站请求 MUST 在任何鉴权判断之前被拒绝（保持 403），不得因携带密钥而放行。
- 已配置 `SNAPSHOT_TOKEN` 时，未携带密钥或密钥不匹配的请求 MUST 返回 401，且 MUST NOT 发起任何上游请求或写入任何数据。
- 未配置 `SNAPSHOT_TOKEN` 时（仅限本地开发场景），系统 MUST 放行请求并记录一条可识别的警告日志。
- 密钥 MUST 支持 `Authorization: Bearer <token>` 与 `x-snapshot-token` 两种传递方式。
- 密钥 MUST NOT 出现在任何响应体、错误信息或日志正文中。

#### Scenario: 携带正确密钥

- **WHEN** 已配置 `SNAPSHOT_TOKEN`，调用方携带匹配的 `Authorization: Bearer <token>`
- **THEN** 请求被处理并返回快照结果

#### Scenario: 密钥缺失或错误

- **WHEN** 已配置 `SNAPSHOT_TOKEN`，请求未携带密钥或密钥不匹配
- **THEN** 系统返回 401，且上游请求计数与数据库写入均无变化

#### Scenario: 未配置密钥的本地开发

- **WHEN** 环境中没有 `SNAPSHOT_TOKEN`
- **THEN** 请求被放行，并在服务端日志中出现一条「快照写入未配置鉴权」的警告

#### Scenario: 跨站请求携带密钥

- **WHEN** 请求来自外部站点且携带正确密钥
- **THEN** 系统仍返回 403，不执行快照

### Requirement: 快照后元数据补全

系统 SHALL 在完成一次快照写入后，对本次参与快照且缺少创建时间或最近推送时间的仓库补全元数据（创建时间、最近推送时间、license、topics），并回写仓库表。

- 单次补全的仓库数量 MUST 有上限（默认 60 个），避免占用过多上游配额。
- 补全请求 MUST 复用既有的并发上限与超时保护，不得绕过。
- 补全失败 MUST NOT 改变快照写入结果或接口成功状态，失败原因 MUST 记录日志并可被识别。
- 已经具备完整元数据的仓库 MUST NOT 触发补全请求。
- 补全结果 MUST 使该仓库在后续榜单、详情与图表响应中不再使用占位值。

#### Scenario: 占位数据被补全

- **WHEN** 本次快照写入的仓库中有一条缺少创建时间
- **THEN** 补全后该仓库的创建时间、推送时间、license、topics 为真实值，且详情接口不再需要现场请求上游

#### Scenario: 超出单次上限

- **WHEN** 缺失元数据的仓库数量超过上限
- **THEN** 系统只补全上限内的仓库，其余留待下一次快照；快照本身仍成功

#### Scenario: 补全失败

- **WHEN** 补全过程遇到上游 404、限流或超时
- **THEN** 快照接口仍返回成功，日志中出现该仓库的补全失败记录，仓库表保持原值

#### Scenario: 记录已完整

- **WHEN** 某仓库已有创建时间与推送时间
- **THEN** 补全阶段不为其发起任何上游请求
