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

系统 SHALL 按 UTC 自然日对已采集仓库做幂等快照存储，保存当日 star、fork、issue 数与在所属窗口榜单中的排名。同一仓库同一天重复写入 MUST 覆盖而非新增；同一日期与窗口的 `ranks` 重跑 MUST 替换整张榜单，不得保留上一次写入但本次已不存在的旧名次行。`snapshots` 行 MUST 按 `(full_name, date)` 幂等覆盖，且不得因 `ranks` 重跑而删除。由于单次快照语句数超过单批上限，写入可能拆成多个 batch；若中途失败，当日 `ranks` 可能只写入部分行，重新执行同一日快照 MUST 幂等覆盖并收敛到完整榜单。

#### Scenario: 同日重复采集

- **WHEN** 同一仓库在同一天内被采集两次
- **THEN** 快照表中该仓库当天只有一条记录，且字段为最后一次采集的值

#### Scenario: 同日重跑条目减少

- **WHEN** 同一日期同一窗口第一次写入 3 条名次，随后重跑只写入 1 条名次
- **THEN** 该日期该窗口的 `ranks` 只剩本次写入的 1 条，旧榜单中多出的 2 条不再存在；其他窗口、其他日期的名次不受影响

#### Scenario: 同日重跑为空榜单

- **WHEN** 同一日期同一窗口重跑时本次没有任何仓库
- **THEN** 该日期该窗口的旧 `ranks` 行全部删除，不残留上一轮名次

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

### Requirement: 每日追踪池快照

系统 SHALL 在每日定时快照中额外维护一个「追踪池」：用 GitHub Search API 按总 star 降序分页获取 star 最高的仓库（查询限定 `stars:>5000`，`per_page=100`，最多 10 页，即上限 1000 个仓库），把元数据写入 `repos`、并按当天 UTC 日期写入 `snapshots`。该刷新 MUST 每个 UTC 日最多执行一次，且只允许通过定时任务或显式 `universe=1` 的手动快照触发。

#### Scenario: 定时任务刷新追踪池

- **WHEN** Cron 以 `window=daily` 触发快照
- **THEN** 系统先刷新追踪池（写入当天追踪池快照与 `delta_ranks`），再构建候选池并计算、写入原有候选池快照名次，使当日 `ranks` 与随后实时榜单读取同一版增量榜；响应中的 `universe` 字段包含 `ok`、`requested`（计划页数）、`fetched`（实际取到的仓库数）与 `pages`（成功页数）

#### Scenario: 未配置 GitHub Token 时收敛页数

- **WHEN** 运行环境没有 `GITHUB_TOKEN`
- **THEN** 系统只请求前 3 页（300 个仓库）并记录一次警告，说明该收敛是 Search 匿名配额所致

#### Scenario: 同日重复触发

- **WHEN** 同一 UTC 日内第二次触发追踪池刷新
- **THEN** 系统跳过抓取并直接返回上一次的结果摘要，不重复消耗 Search 配额

#### Scenario: 追踪池抓取失败

- **WHEN** 所有分页请求都失败
- **THEN** 系统不写入该日的追踪池快照与增量榜，`universe.ok=false` 且 `error` 说明原因，快照整体仍返回成功

#### Scenario: 部分分页失败

- **WHEN** 第 4 页失败而前 3 页成功
- **THEN** 系统用已取到的 300 个仓库继续写入，并在 `universe` 中报告 `pages=3`，不抛出异常

### Requirement: 全站增量预计算

追踪池快照写入后，系统 SHALL 基于 `snapshots` 为 daily、weekly、monthly 三个窗口各计算一次 star 增量，并把每个窗口增量为正的前 200 名写入 `delta_ranks(date, window, full_name, delta, stars)`。窗口有效baseline MUST 与 `computeDelta` 的覆盖判据一致：baseline 快照日期不晚于「今天 - (窗口天数 - 1) 天」，且必须早于今天，否则该仓库不进入增量榜。

#### Scenario: 计算出跨天增量

- **WHEN** 某仓库今天与 7 天前都有追踪池快照，且 7 天前快照日期不晚于「今天 - 6 天」
- **THEN** weekly 增量榜包含该仓库，`delta` 等于两者 star 之差

#### Scenario: 快照不足一个窗口

- **WHEN** 某仓库只有今天与昨天的快照
- **THEN** 它出现在 daily 增量榜（若有正增量），但不进入 weekly 与 monthly 增量榜

#### Scenario: 只收录正增量

- **WHEN** 某仓库窗口内 star 下降
- **THEN** 它不出现在该窗口的增量榜中

#### Scenario: 掉出追踪池的仓库

- **WHEN** 某仓库最近一次快照日期早于今天
- **THEN** 它不进入今天的增量榜

### Requirement: 追踪数据保留期

系统 SHALL 在追踪池刷新成功后顺带清理陈旧数据：删除 14 天前的 `delta_ranks` 记录，以及追踪池仓库 120 天前的 `snapshots` 记录。清理失败 MUST 只记录警告，不影响快照成功语义。

#### Scenario: 例行清理

- **WHEN** 追踪池刷新成功且存在 14 天前的增量榜记录
- **THEN** 这些记录被删除，当日之前的候选池快照不受影响
