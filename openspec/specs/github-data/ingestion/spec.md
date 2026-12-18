# github-data/ingestion Specification

## Purpose
定义 GitHub 热度数据的采集、标准化、缓存与历史快照能力，为榜单和图表提供可信、可降级的数据来源。

## Requirements

### Requirement: 采集 GitHub Trending 榜单

系统 SHALL 采集 `https://github.com/trending` 在 daily、weekly、monthly 三个时间窗口下的榜单，并从中提取仓库全名、描述、主语言、当前 star 数、fork 数以及该窗口内的新增 star 数。解析结果 MUST 使用内部 `TrendingEntry` 结构：`repo`（`RepoRecord`，含 `fullName`、`description`、`language`、`stars`、`forks` 等）与 `delta`（`number | null`，解析失败 MUST 为 `null` 而不是 `0`）。窗口由调用方通过 `window` 参数指定；数据来源由上层记为 Trending（`sources.trending`），经 `computeDelta` 回退使用官方增量时标记 `deltaSource='trending'`。

#### Scenario: 正常采集周榜

- **WHEN** 采集器请求 `since=weekly` 的 Trending 页面且页面结构符合预期
- **THEN** 系统返回不少于 10 条 `TrendingEntry`，每条包含非空的 `repo.fullName`、`repo.language`、`repo.stars` 与 `delta` 字段，解析正常时 `delta` 为正整数

#### Scenario: 页面结构变更

- **WHEN** Trending 页面改版导致无法解析出任何仓库行
- **THEN** `parseTrendingHtml` 返回空列表；`fetchTrending` 记录含窗口与「可能是页面结构变更」的警告并抛出解析错误（由 `withCache` 尝试 stale 降级，否则上层捕获并把该来源视为失败），不产生未捕获异常，且不影响 Search API 数据源

#### Scenario: 增量解析失败

- **WHEN** 某条仓库行的窗口增量文本缺失或无法解析为数字
- **THEN** 该条目的 `delta` 为 `null`，不得回退为 `0`，上层不得把它当作有效官方增量参与排序

#### Scenario: 指定时间窗口

- **WHEN** 调用方请求 `window=monthly`
- **THEN** 系统只返回 monthly 榜单数据，请求上游时携带 `since=monthly`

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

系统 SHALL 对上游响应做带 TTL 的缓存（Trending 不超过 10 分钟，Search 结果不超过 6 小时），并在上游失败时优先返回未过期或已过期的上次成功数据。并发上游请求 MUST 控制在 4 个以内。进程内缓存 MUST 是有界的：最多保留 256 个条目，采用 LRU 淘汰，命中时刷新顺序，读取或写入遇到已过期条目时 MUST 主动清理（读取过期条目仍可保留其内容作为本次上游失败时的 stale 兜底，但不得继续占用缓存容量）。持久化缓存表 `http_cache` MUST 在写入路径按不超过每小时一次的频率自动清理过期超过 7 天的行（清理失败只记录警告，不得影响本次写入），并保留既有显式清理入口（Cron `prune=1`）与 7 天保留期。

#### Scenario: 缓存命中

- **WHEN** 在 TTL 内重复请求同一榜单
- **THEN** 系统直接返回缓存结果，且不发起新的上游请求

#### Scenario: 上游失败但有旧数据

- **WHEN** 上游请求失败且存在已过期的缓存
- **THEN** 系统返回旧数据，附带 `stale=true` 与上次成功时间，界面据此展示提示

#### Scenario: 内存缓存达到条目上限

- **WHEN** 进程内缓存已保存 256 个条目后又写入一个新 key
- **THEN** 最久未使用的条目被淘汰，缓存条目总数不超过 256；被淘汰 key 的后续请求会重新经过持久化缓存或 loader

#### Scenario: 读取命中刷新 LRU 顺序

- **WHEN** 某 key 在缓存接近上限时被命中读取
- **THEN** 该 key 被视为最近使用，容量淘汰时优先淘汰其它更久未使用的 key

#### Scenario: 过期条目被清理

- **WHEN** 内存缓存中的条目超过 TTL 后再次读取或发生写入
- **THEN** 过期条目不再占用缓存容量；若本次 loader 失败，读取该 key 的调用方仍可获得它作为 stale 兜底

#### Scenario: http_cache 写路径自动清理

- **WHEN** 写入 `http_cache` 且距上次自动清理已超过节流间隔
- **THEN** 系统自动删除过期超过 7 天的行，仍保留保留期内的过期行供 stale 降级；自动清理抛错时仅记录警告，写入仍然成功

### Requirement: 快照写入鉴权

系统 SHALL 要求触发快照写入的调用方携带 `SNAPSHOT_TOKEN` 共享密钥，支持 `Authorization: Bearer <token>` 与 `x-snapshot-token`，且密钥 MUST NOT 出现在响应体、错误信息或日志正文中。鉴权顺序、生产/本地判定与 Host 解析规则 MUST 符合以下场景。

#### Scenario: 携带正确密钥

- **WHEN** 已配置 `SNAPSHOT_TOKEN`，调用方携带匹配的 `Authorization: Bearer <token>`
- **THEN** 请求被处理并返回快照结果

#### Scenario: 密钥缺失或错误

- **WHEN** 已配置 `SNAPSHOT_TOKEN`，请求未携带密钥或密钥不匹配
- **THEN** 系统返回 401，且上游请求计数与数据库写入均无变化

#### Scenario: 未配置密钥的本地开发

- **WHEN** 运行环境没有 `SNAPSHOT_TOKEN`、显式处于非生产环境且请求 Host 为合法本地地址（`localhost`、`*.localhost`、`127.0.0.1`、`::1`，可带合法端口；缺失或畸形 Host 视为非本地）
- **THEN** 请求被放行，并在服务端日志中出现一次未配置 `SNAPSHOT_TOKEN` 的警告

#### Scenario: 未配置密钥的生产环境

- **WHEN** 处于生产运行时（`NEXTJS_ENV=production`、`NODE_ENV=production`，或两者均未设置/空串/未知值）且请求 Host 非本地地址，运行环境没有 `SNAPSHOT_TOKEN` 且未配置 `ALLOW_INSECURE_SNAPSHOT=1`
- **THEN** 系统返回 503 与可读错误信息，且上游请求计数与数据库写入均无变化

#### Scenario: 畸形 Host 失败关闭

- **WHEN** 生产环境下请求带 `[::1]evil`、`[::1evil`、`localhost:evil`、`localhost:`、`localhost@evil` 等畸形 Host 且未配置 `SNAPSHOT_TOKEN`
- **THEN** 系统视为非本地并返回 503，不回退为放行

#### Scenario: Host 严格解析

- **WHEN** 生产环境未配置 `SNAPSHOT_TOKEN`，请求 Host 分别为 `LOCALHOST:3000`、`app.localhost:3000`、`127.0.0.1:3000`、`[::1]:3000` 或 `[::1]`
- **THEN** 这些合法本地地址被放行；其余非本地地址及含非法字符、畸形括号、非数字或越界端口、尾部垃圾的 Host 视为非本地并返回 503

#### Scenario: 显式允许不安全快照

- **WHEN** 生产环境未配置 `SNAPSHOT_TOKEN`，但显式配置 `ALLOW_INSECURE_SNAPSHOT=1`
- **THEN** 请求被放行并记录未配置令牌的警告

#### Scenario: 跨站请求携带密钥

- **WHEN** 请求来自外部站点且携带正确密钥
- **THEN** 系统仍返回 403，不执行快照

### Requirement: 健康检查配置告警

`GET /api/health` 的 200 响应 SHALL 在保留既有字段的同时包含只读 `warnings` 数组；未配置 `SNAPSHOT_TOKEN` 时 MUST 包含可识别的配置告警（code 为 `SNAPSHOT_TOKEN_MISSING`），且 MUST NOT 泄漏任何令牌值或敏感配置内容。

#### Scenario: 健康检查暴露配置告警

- **WHEN** 未配置 `SNAPSHOT_TOKEN` 并请求 `GET /api/health`
- **THEN** 200 响应的既有字段保持不变，`warnings` 数组包含 `SNAPSHOT_TOKEN_MISSING` 告警；响应中不出现任何令牌值

### Requirement: 快照后元数据补全

系统 SHALL 在完成一次快照写入后，对本次参与快照且缺少创建时间或最近推送时间的仓库补全元数据（创建时间、最近推送时间、license、topics）并回写仓库表。已经具备完整元数据的仓库 MUST NOT 触发补全请求。补全结果 MUST 使该仓库在后续榜单、详情与图表响应中不再使用占位值。

#### Scenario: 占位数据被补全

- **WHEN** 本次快照写入的仓库中有一条缺少创建时间
- **THEN** 补全后该仓库的创建时间、推送时间、license、topics 为真实值，且详情接口不再需要现场请求上游

#### Scenario: 记录已完整

- **WHEN** 某仓库已有创建时间与推送时间
- **THEN** 补全阶段不为其发起任何上游请求

### Requirement: 元数据补全预算与结果

单次快照后的元数据补全 MUST 有界：请求数不超过上限（默认 10 个），并发不超过上限（默认 3），并受总时间预算约束（默认 8 秒）；预算耗尽后 MUST 停止发起新请求，进行中的请求按剩余预算超时处理。补全结果 MUST 包含 `attempted`、`succeeded`、`failed`、`skipped`、`budgetExhausted`，其中 `skipped` 为符合条件但未发起请求的数量，`budgetExhausted=true` 表示因时间预算耗尽提前停止。补全失败或超时 MUST NOT 改变快照写入结果或接口成功状态，每条失败原因 MUST 记录含仓库全名的日志并可被识别；存在失败或预算耗尽时 MUST 输出汇总计数日志。失败仓库不做持久负缓存，留待后续快照按同一上限重试；预算约束只作用于上游详情请求，本地 `repos` 表写入不计入预算且不得因预算被误判为失败。

#### Scenario: 超出单次上限

- **WHEN** 缺失元数据的仓库数量超过默认上限 10 个
- **THEN** 系统只对前 10 个发起补全请求，`attempted=10`、`skipped` 为超出数量、`budgetExhausted=false`，其余留待下一次快照；快照本身仍成功

#### Scenario: 时间预算耗尽

- **WHEN** 补全过程耗时达到时间预算，仍有候选仓库未处理
- **THEN** 系统停止发起新请求，结果标记 `budgetExhausted=true` 且 `skipped` 反映未处理数量，快照仍返回成功

#### Scenario: 补全失败

- **WHEN** 补全过程遇到上游 404、限流、超时或并发上限
- **THEN** 快照接口仍返回成功，`failed` 计数增加，日志中出现该仓库全名的补全失败记录与汇总计数，仓库表保持原值

#### Scenario: 失败仓库后续重试

- **WHEN** 某仓库在本次补全中失败，之后再次执行快照
- **THEN** 系统不因上次失败而永久跳过该仓库，在单次上限与时间预算内重新尝试补全

### Requirement: 每日追踪池快照

系统 SHALL 在每日定时快照中额外维护一个「追踪池」：用 GitHub Search API 按总 star 降序分页获取 star 最高的仓库（查询限定 `stars:>5000`，`per_page=100`，最多 10 页，即上限 1000 个仓库），把元数据写入 `repos`、并按当天 UTC 日期写入 `snapshots`。该刷新 MUST 每个 UTC 日最多执行一次，且只允许通过定时任务或显式 `universe=1` 的手动快照触发。刷新成功 MUST 记录刷新标记与结果摘要；同日重复触发 MUST 返回保存的上次摘要（并标记 `deduped=true`）而不是全零摘要。

#### Scenario: 定时任务刷新追踪池

- **WHEN** Cron 以 `window=daily` 触发快照
- **THEN** 系统先刷新追踪池（写入当天追踪池快照与 `delta_ranks`），再构建候选池并计算、写入原有候选池快照名次，使当日 `ranks` 与随后实时榜单读取同一版增量榜；响应中的 `universe` 字段包含 `ok`、`requested`（计划页数）、`fetched`（实际取到的仓库数）与 `pages`（成功页数）

#### Scenario: 未配置 GitHub Token 时收敛页数

- **WHEN** 运行环境没有 `GITHUB_TOKEN`
- **THEN** 系统只请求前 3 页（300 个仓库）并记录一次警告，说明该收敛是 Search 匿名配额所致

#### Scenario: 同日重复触发

- **WHEN** 同一 UTC 日内第二次触发追踪池刷新
- **THEN** 系统跳过抓取并返回上一次的结果摘要（`requested`/`fetched`/`pages`/`deltaRanks` 与上次一致，`deduped=true`），不重复消耗 Search 配额；若旧标记未保存摘要则返回明确带 `deduped=true` 的零计数摘要

#### Scenario: 追踪池抓取失败

- **WHEN** 所有分页请求都失败
- **THEN** 系统不写入该日的追踪池快照与增量榜，`universe.ok=false` 且 `error` 说明原因，快照整体仍返回成功

#### Scenario: 部分分页失败

- **WHEN** 第 4 页失败而前 3 页成功
- **THEN** 系统用已取到的 300 个仓库继续写入，并在 `universe` 中报告 `pages=3`，不抛出异常

#### Scenario: 增量窗口全部失败

- **WHEN** daily、weekly、monthly 三个窗口的增量预计算或 `delta_ranks` 写入全部失败
- **THEN** 系统不写入刷新标记（允许同日后续触发重试），返回 `universe.ok=false` 与说明原因的 `error`，已写入的追踪池元数据与快照保持且可幂等覆盖；快照整体仍返回成功

#### Scenario: 部分窗口失败不写刷新标记

- **WHEN** daily、weekly、monthly 中任一窗口的增量预计算或 `delta_ranks` 写入失败（其余窗口成功）
- **THEN** 系统继续处理其余窗口并保持 `universe.ok=true`，但在摘要中返回 `failedWindows` 且 MUST NOT 写入刷新标记、不执行清理；同日后续触发会重新抓取并完整覆盖所有窗口，全部成功后才写入标记与摘要

### Requirement: 全站增量预计算

追踪池快照写入后，系统 SHALL 基于 `snapshots` 为 daily、weekly、monthly 三个窗口各计算一次 star 增量，并把每个窗口增量为正的前 200 名写入 `delta_ranks(date, window, full_name, delta, stars)`。窗口有效baseline MUST 与 `computeDelta` 的覆盖判据一致：baseline 快照日期不晚于「今天 - (窗口天数 - 1) 天」，且必须早于今天，否则该仓库不进入增量榜。写入某个 `(date, window)` MUST 先删除该日期窗口的旧行再插入新行；由于最多约 201 条语句超过单批上限而按 50 条分批，跨 batch 非原子，中途失败 MUST 记录包含日期、窗口、行数的错误日志并向调用方抛出，同一 `(date, window)` 重新执行 MUST 完整覆盖并收敛。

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

#### Scenario: 预计算榜写入中途失败与重试收敛

- **WHEN** `replaceDeltaRanks` 在写入某个 `(date, window)` 的后续批次时失败
- **THEN** 系统记录含日期、窗口与行数的错误日志并向上抛出；该 `(date, window)` 可能暂时缺失或只含部分新行，上层因任一窗口失败不写刷新标记，同日重新触发刷新时再次先删后写，旧行被清除且完整写入新榜后收敛

### Requirement: 追踪数据保留期

系统 SHALL 在追踪池刷新成功后顺带清理陈旧数据：删除 14 天前的 `delta_ranks` 记录，以及历史追踪池成员（记录最近出现日期的成员表）在 120 天前的 `snapshots` 记录。清理 MUST 按历史成员集合而非仅按当日抓取名单进行，使掉出名单的成员快照也会过期清理；同时 MUST NOT 删除在同一日期存在 `ranks` 名次的快照行（候选池/榜单历史不可被追踪池保留策略误伤）。清理失败 MUST 只记录警告，不影响快照成功语义。

#### Scenario: 例行清理

- **WHEN** 追踪池刷新成功且存在 14 天前的增量榜记录
- **THEN** 这些记录被删除，当日之前的候选池快照不受影响

#### Scenario: 掉出名单的历史成员

- **WHEN** 某仓库曾在追踪池中（记录在成员表）但今天已不在抓取名单，且其 120 天前的快照没有对应日期的 `ranks` 名次
- **THEN** 该仓库 120 天前的快照在刷新后被清理，保留期内的快照保留

#### Scenario: 候选池快照受保护

- **WHEN** 某历史成员在 120 天前的快照同日存在 `ranks` 名次
- **THEN** 该快照不会被追踪池清理删除
