# github-data/ingestion 增量规格：安全与稳定性加固

## MODIFIED Requirements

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

系统 SHALL 要求触发快照写入的调用方携带共享密钥，密钥通过环境变量 `SNAPSHOT_TOKEN` 配置。

- 跨站请求 MUST 在任何鉴权判断之前被拒绝（保持 403），不得因携带密钥而放行。
- 已配置 `SNAPSHOT_TOKEN` 时，未携带密钥或密钥不匹配的请求 MUST 返回 401，且 MUST NOT 发起任何上游请求或写入任何数据。
- 未配置 `SNAPSHOT_TOKEN` 时，系统 MUST 区分本地开发例外与生产环境：
  - 当运行于生产（`NEXTJS_ENV === 'production'`）且请求 Host 不是本地地址（`localhost`、`*.localhost`、`127.0.0.1`、`::1`；缺失 Host 视为非本地）时，除非显式配置 `ALLOW_INSECURE_SNAPSHOT=1`，否则 MUST 失败关闭：返回 503 且 MUST NOT 发起任何上游请求或写入任何数据。
  - 本地开发（非生产运行时或本地 Host）或显式配置 `ALLOW_INSECURE_SNAPSHOT=1` 时，系统 MUST 放行请求并记录一条可识别的警告日志。
- 密钥 MUST 支持 `Authorization: Bearer <token>` 与 `x-snapshot-token` 两种传递方式。
- 密钥 MUST NOT 出现在任何响应体、错误信息或日志正文中。
- 健康检查接口 `GET /api/health` 的 200 响应 MUST 包含只读的 `warnings` 数组；未配置 `SNAPSHOT_TOKEN` 时 MUST 包含一条可识别的配置告警（例如 code 为 `SNAPSHOT_TOKEN_MISSING`），且不得泄漏任何令牌值或敏感配置内容。

#### Scenario: 携带正确密钥

- **WHEN** 已配置 `SNAPSHOT_TOKEN`，调用方携带匹配的 `Authorization: Bearer <token>`
- **THEN** 请求被处理并返回快照结果

#### Scenario: 密钥缺失或错误

- **WHEN** 已配置 `SNAPSHOT_TOKEN`，请求未携带密钥或密钥不匹配
- **THEN** 系统返回 401，且上游请求计数与数据库写入均无变化

#### Scenario: 未配置密钥的本地开发

- **WHEN** 运行环境没有 `SNAPSHOT_TOKEN` 且处于非生产环境或请求 Host 为本地地址
- **THEN** 请求被放行，并在服务端日志中出现一次「快照写入未配置鉴权」的警告

#### Scenario: 未配置密钥的生产环境

- **WHEN** `NEXTJS_ENV=production` 且请求 Host 非本地地址，运行环境没有 `SNAPSHOT_TOKEN` 且未配置 `ALLOW_INSECURE_SNAPSHOT=1`
- **THEN** 系统返回 503 与可读错误信息，且上游请求计数与数据库写入均无变化

#### Scenario: 显式允许不安全快照

- **WHEN** 生产环境未配置 `SNAPSHOT_TOKEN`，但显式配置 `ALLOW_INSECURE_SNAPSHOT=1`
- **THEN** 请求被放行并记录未配置令牌的警告

#### Scenario: 健康检查暴露配置告警

- **WHEN** 未配置 `SNAPSHOT_TOKEN` 并请求 `GET /api/health`
- **THEN** 200 响应的既有字段保持不变，`warnings` 数组包含 `SNAPSHOT_TOKEN_MISSING` 告警；响应中不出现任何令牌值

#### Scenario: 跨站请求携带密钥

- **WHEN** 请求来自外部站点且携带正确密钥
- **THEN** 系统仍返回 403，不执行快照

### Requirement: 快照后元数据补全

系统 SHALL 在完成一次快照写入后，对本次参与快照且缺少创建时间或最近推送时间的仓库补全元数据（创建时间、最近推送时间、license、topics），并回写仓库表。

- 单次补全的仓库数量 MUST 有上限（默认 10 个），总请求数 MUST NOT 超过该上限。
- 补全并发 MUST 有上限（默认 3），不得绕过既有上游请求的并发与超时保护。
- 单次补全 MUST 受总时间预算约束（默认 8 秒）：预算耗尽后 MUST 停止发起新请求，进行中的请求按剩余预算超时处理。
- 补全结果 MUST 包含 `attempted`、`succeeded`、`failed`、`skipped` 与 `budgetExhausted`：`skipped` 为符合条件但因单次上限或预算耗尽未发起请求的仓库数，`budgetExhausted=true` 表示本次因时间预算耗尽提前停止。
- 补全失败或超时 MUST NOT 改变快照写入结果或接口成功状态，失败原因 MUST 记录日志并可被识别。
- 已经具备完整元数据的仓库 MUST NOT 触发补全请求。
- 补全结果 MUST 使该仓库在后续榜单、详情与图表响应中不再使用占位值。

#### Scenario: 占位数据被补全

- **WHEN** 本次快照写入的仓库中有一条缺少创建时间
- **THEN** 补全后该仓库的创建时间、推送时间、license、topics 为真实值，且详情接口不再需要现场请求上游

#### Scenario: 超出单次上限

- **WHEN** 缺失元数据的仓库数量超过默认上限 10 个
- **THEN** 系统只对前 10 个发起补全请求，`attempted=10`、`skipped` 为超出数量、`budgetExhausted=false`，其余留待下一次快照；快照本身仍成功

#### Scenario: 时间预算耗尽

- **WHEN** 补全过程耗时达到时间预算，仍有候选仓库未处理
- **THEN** 系统停止发起新请求，结果标记 `budgetExhausted=true` 且 `skipped` 反映未处理数量，快照仍返回成功

#### Scenario: 补全失败

- **WHEN** 补全过程遇到上游 404、限流、超时或并发上限
- **THEN** 快照接口仍返回成功，`failed` 计数增加，日志中出现该仓库的补全失败记录，仓库表保持原值

#### Scenario: 记录已完整

- **WHEN** 某仓库已有创建时间与推送时间
- **THEN** 补全阶段不为其发起任何上游请求
