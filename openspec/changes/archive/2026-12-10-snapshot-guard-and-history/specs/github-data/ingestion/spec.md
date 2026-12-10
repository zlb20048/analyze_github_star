# Spec Delta

## ADDED Requirements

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
