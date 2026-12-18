# dashboard/experience 增量规格：P2 质量收口

## ADDED Requirements

### Requirement: 语言筛选候选目录

系统 MUST 为语言筛选下拉维护一份不受当前 `language` 收窄的候选目录。该目录 MUST 与当前时间窗口、榜单维度、历史日期（若有）以及非语言筛选上下文（`topic`、`keyword`）对应：未选择语言时可由主请求响应填充；已选择语言或深链直接带 `language` 时 MUST 以同一上下文补拉一次不带 `language` 的请求。候选目录缓存 key MUST 至少包含 `window`、`dimension` 与 `date`（并包含 `topic`/`keyword`），补拉请求 MUST 携带当前 `dimension`（未指定时由服务端默认 `star-delta`），切换历史日期、维度或筛选上下文时 MUST NOT 复用另一上下文的旧目录。

#### Scenario: 历史日期的语言目录

- **WHEN** 用户在历史快照 `date=2026-12-09` 下选择 `language=Go`
- **THEN** 补拉的候选目录请求包含 `window` 与 `date=2026-12-09`，返回该历史日期的语言目录而不是今天或其他日期的目录

#### Scenario: 切换日期不复用旧缓存

- **WHEN** 用户先在实时视图获取了语言目录，再切换到另一个历史日期
- **THEN** 系统按包含新 `date` 的缓存 key 重新获取候选目录，不复用实时或旧日期的缓存结果

### Requirement: 聚合表增量配色

聚合表（语言 / 主题 / 组织）的增量数值 MUST 按正负零选择颜色：正增量使用成功色、负增量使用危险色、零增量使用中性色，与榜单「名次变化」徽标（`RankDeltaBadge`）的正/负/零语义一致；桌面端表格与移动端卡片 MUST 使用同一套配色规则。

#### Scenario: 负增量显示危险色

- **WHEN** 某聚合行的窗口增量为负数
- **THEN** 桌面端表格与移动端卡片中的该增量文本均使用危险色，而不是成功色

### Requirement: 接口错误响应脱敏与请求标识

所有 API 路由在发生 500/503 内部错误时 MUST 仅返回通用错误文案、错误码/请求标识（`requestId`）及必要的公开上下文（如 health 的 `ok:false`），MUST NOT 在生产环境回显内部异常消息或堆栈。服务端日志 MUST 记录同一 `requestId` 与原始异常以便关联排查。生产运行时 MUST 与鉴权共用同一判定（`isProductionRuntime`）：`NEXTJS_ENV=production` 或 `NODE_ENV=production` 任一成立即生产，两者均未设置、为空串或为未知值时也 MUST 按生产 fail-closed 处理，仅显式 `development`/`test` 视为非生产。仅当运行时为非生产且显式配置 `EXPOSE_ERROR_DETAIL=1` 时 MAY 在错误响应中附带 `detail`；既有 400/401/403/404/429 业务错误与「两条上游全部失败」的 503 响应结构保持不变。

#### Scenario: 生产环境不泄漏内部错误

- **WHEN** 生产环境下某 API 遇到未预期异常并返回 500 或 503
- **THEN** 响应体包含通用 `error` 与 `requestId`，不包含原始异常消息；服务端日志包含同一 `requestId` 与异常详情

#### Scenario: 开发环境显式回显

- **WHEN** 非生产环境设置 `EXPOSE_ERROR_DETAIL=1` 后某 API 返回 500
- **THEN** 响应体在 `{ error, requestId }` 之外附带 `detail` 原始异常信息；未设置该变量时不附带 `detail`

#### Scenario: 仅配置 NEXTJS_ENV=production 时不回显 detail

- **WHEN** 运行时仅设置 `NEXTJS_ENV=production`（`NODE_ENV` 未注入）且误设 `EXPOSE_ERROR_DETAIL=1`，某 API 返回 500
- **THEN** 响应体只包含通用 `error` 与 `requestId`，不包含 `detail` 或原始异常信息
