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

系统 SHALL 支持以下排行维度：`star-delta`（窗口内 star 增量）、`new-repos`（窗口内新建仓库按当前 star 排序）、`language`（按主语言聚合的增量、仓库数与总 star）、`topic`（按 topic 聚合）、`owner`（按组织/作者聚合）。

#### Scenario: star 增量榜

- **WHEN** 请求维度为 `star-delta`
- **THEN** 返回按窗口增量降序排列的仓库列表，每条包含 `fullName`、`owner`、`language`、`delta`、`stars`、`deltaSource`

#### Scenario: 语言聚合榜

- **WHEN** 请求维度为 `language`
- **THEN** 返回每种语言的累计增量 `delta`、仓库数 `count` 与总 star `stars`（无 `null` 语言归入「其他」），并按总增量降序排列，总增量并列时按仓库数降序

#### Scenario: 新建仓库榜

- **WHEN** 请求维度为 `new-repos` 且窗口为 `monthly`
- **THEN** 只包含 `createdAt` 在 30 天内的仓库，并按当前 star 数降序排列

### Requirement: 筛选条件

榜单查询 SHALL 支持 `language`、`topic`、`keyword` 三个可选筛选条件，多个条件之间为 AND 关系。`keyword` MUST 对仓库全名与描述做不区分大小写的包含匹配。三个筛选参数在去除首尾空白后长度 MUST 不超过 64 个字符，且 MUST 满足各自字符集：`language` 只允许 Unicode 字母/数字与空格、`.`、`+`、`#`、`_`、`-`；`topic` 只允许 ASCII 字母/数字与 `-` 且首字符不能为 `-`；`keyword` 只允许 Unicode 字母/数字与空格、`.`、`_`、`+`、`#`、`@`、`/`、`-`。任一参数超长或包含不允许的字符时，系统 MUST 返回 400（service 层抛出参数校验错误），且 MUST NOT 发起任何上游请求或读取快照数据。

#### Scenario: 组合筛选

- **WHEN** 请求同时包含 `language=Rust` 与 `keyword=agent`
- **THEN** 返回的每个仓库主语言为 Rust，且全名或描述包含 `agent`

#### Scenario: 无匹配结果

- **WHEN** 筛选条件没有匹配到任何仓库
- **THEN** 系统返回空数组与 `total=0`，而不是报错

#### Scenario: 合法的特殊语言与关键字

- **WHEN** 请求 `language=C++`、`language=Jupyter%20Notebook`、`topic=machine-learning` 或 `keyword=next.js`
- **THEN** 参数通过校验并正常按筛选语义返回结果

#### Scenario: 筛选参数超长

- **WHEN** `language`、`topic` 或 `keyword` 去除首尾空白后长度超过 64 个字符
- **THEN** 系统返回 400 与可读错误信息，且不发起任何上游请求

#### Scenario: 筛选参数包含非法字符

- **WHEN** `language=Go%3Cscript%3E`、`topic=bad%20topic` 或 `keyword=hello%3Bdrop`
- **THEN** 系统返回 400 与可读错误信息，且不发起任何上游请求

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

系统 SHALL 支持通过 `date=YYYY-MM-DD` 查询该 UTC 自然日已落库的榜单快照，并在响应中回显 `snapshotDate` 与 `historical=true`。历史查询下每条仓库的 star/fork/issue 与名次 MUST 取自该日快照，`delta` MUST 为 `null` 且 `deltaSource` MUST 为 `insufficient`，响应 `rankDeltaAvailable` MUST 为 `false` 且每条 `rankDelta` MUST 为 `null`。维度、筛选与 `limit` MUST 继续可用；`star-delta` 维度在历史视图因没有增量基准而按当日 `star` 数降序排列。

#### Scenario: 查询已落库日期

- **WHEN** 请求 `date=2026-12-09&window=weekly`
- **THEN** 返回该日周榜的仓库与名次，`snapshotDate=2026-12-09`、`historical=true`，每条 `delta` 为 `null`

#### Scenario: 日期无快照

- **WHEN** 请求一个从未采集的日期（窗口为 `daily`/`weekly`/`monthly`）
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

### Requirement: 历史快照不支持全部时间窗口

历史快照只落库 `daily`、`weekly`、`monthly`，历史视图 MUST NOT 支持 `all` 窗口。请求同时包含 `date` 与 `window=all` 时，服务层 MUST 抛出专用错误（与「该日期没有快照」区分），API MUST 返回 400 与可读中文错误信息，且校验 MUST 先于快照存在性判断。实时 `window=all` MUST 保持原有行为（不计算增量、按当前 star 降序）。

#### Scenario: 历史模式请求全部时间窗口

- **WHEN** 请求 `date=2026-12-09&window=all`
- **THEN** 系统返回 400 与明确说明「历史快照不支持全部时间」的中文错误信息，响应 `validWindows` 只包含 `daily`、`weekly`、`monthly`

#### Scenario: 历史全部时间优先于无快照判断

- **WHEN** 请求 `date=2026-12-09&window=all`，但该日期没有任何已落库快照
- **THEN** 系统仍返回 400（历史不支持 `all`），而不是 404「该日期没有快照」，且不读取快照表

#### Scenario: 实时全部时间窗口不受影响

- **WHEN** 请求 `window=all` 且不传 `date`
- **THEN** 正常返回累计 Star 榜单，`delta` 为 `null`、`deltaSource=insufficient`、按当前 star 降序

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

### Requirement: 公开榜单接口速率限制

公开的 `GET /api/rankings` MUST 在进入边缘缓存与业务逻辑之前按客户端 IP 做速率限制。默认每个 IP 每 60 秒窗口最多 120 次请求；客户端 IP 优先取 `cf-connecting-ip`，没有时取 `x-forwarded-for` 第一段，都没有时归并为 `unknown`。限流计数 MUST 按路由命名空间（`scope`）隔离，`/api/rankings` 与 `/api/repos` 各自使用独立计数桶、互不挤占额度。超过限制时 MUST 返回 429 JSON 错误响应并携带以秒为单位的 `Retry-After` 响应头，且 MUST NOT 读取数据库、请求上游或写入边缘缓存。速率计数表 MUST 有容量上限（最多 5000 个 `scope:ip` 条目），达到上限时清理过期窗口并按插入顺序淘汰最旧条目。由于当前部署无独立限流基础设施，进程内计数是 per-isolate 的最佳努力限制，多实例下总量上限会按实例数近似放大；该取舍 MUST 在代码注释与部署文档中说明。

#### Scenario: 窗口内未超限

- **WHEN** 同一 IP 在 60 秒窗口内请求 `/api/rankings` 不超过 120 次
- **THEN** 请求正常进入榜单计算流程并返回 200

#### Scenario: 触发限流

- **WHEN** 同一 IP 在 60 秒窗口内第 121 次请求 `/api/rankings`
- **THEN** 系统返回 429、响应体包含可读中文错误信息、`Retry-After` 为正整数秒，且本次请求不读取数据库/上游

#### Scenario: 窗口重置

- **WHEN** 计数窗口结束后同一 IP 再次请求
- **THEN** 计数重置，请求重新被放行

### Requirement: 仓库详情接口路径校验与速率限制

`GET /api/repos/[...slug]` 的路径 MUST 恰好为 `owner/name` 两段。`owner` MUST 符合 GitHub 用户名规则（≤39、仅字母数字与连字符、首尾非连字符）；`name` MUST ≤100 且匹配 `[A-Za-z0-9_.-]+`，但 MUST 拒绝 `.`/`..` 点段；非法路径返回 400 且 MUST NOT 读库或触上游。上游 URL 的 owner/name MUST 分别 `encodeURIComponent`。接口 MUST 在业务逻辑前复用 120 次/60 秒 IP 限流（独立 `repos` 计数桶，429 + `Retry-After`）。`/api/history` 的 `fullName` MUST 复用同一校验。

#### Scenario: 非法路径段被拒绝

- **WHEN** 请求 `/api/repos/../etc/passwd`、`/api/repos/owner/.`、`/api/repos/owner/..`、`/api/repos/-owner/repo`、`/api/repos/owner_/repo` 或超过长度上限的仓库名
- **THEN** 系统返回 400 与可读错误信息，且不读取 repos 表、不请求 GitHub 上游

#### Scenario: 点开头仓库名被接受

- **WHEN** 请求 `/api/repos/github/.github` 或 `/api/history?fullName=github/.github`
- **THEN** 路径通过校验并进入正常查询流程，而不是返回 400

#### Scenario: 上游 URL 分段编码

- **WHEN** 构造 `GET /repos/{owner}/{name}` 上游请求
- **THEN** owner 与 name 分别经过 `encodeURIComponent` 后再拼接，不允许原始字符串直接进入路径

#### Scenario: 仓库详情限流

- **WHEN** 同一 IP 在 60 秒窗口内第 121 次请求 `/api/repos/owner/name`
- **THEN** 系统返回 429 与正整数 `Retry-After`，且本次请求不读取数据库、不触上游、不进入业务处理

#### Scenario: 不同路由计数桶隔离

- **WHEN** 同一 IP 已耗尽 `/api/rankings` 的 120 次额度
- **THEN** 该 IP 访问 `/api/repos` 仍可正常放行，不受榜单接口计数影响
