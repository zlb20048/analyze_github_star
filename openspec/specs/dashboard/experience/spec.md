# dashboard/experience Specification

## Purpose
定义仪表盘的页面结构、筛选交互、详情视图与各类状态反馈，保证用户在数据加载、缺失或过期时仍能理解当前看到的内容。

## Requirements

### Requirement: 页面布局

系统 SHALL 提供单页仪表盘，包含顶部工具栏（标题、时间窗口切换、主题切换、数据更新时间）、主体图表区与榜单区。主体图表区 MUST 采用响应式网格，在宽度不小于 1280px 时每行至少放置 2 张图表。

#### Scenario: 桌面宽度

- **WHEN** 视口宽度为 1440px
- **THEN** 工具栏横向排列，图表网格每行显示 2 到 3 张图表，榜单与图表同屏可见

#### Scenario: 窄屏

- **WHEN** 视口宽度为 390px
- **THEN** 工具栏控件换行或折叠，图表单列纵向排列，不出现横向滚动条

### Requirement: 全局筛选

系统 SHALL 提供时间窗口、语言、topic 与关键词筛选，筛选状态 MUST 同步到 URL 查询参数，并在页面刷新或分享链接后恢复。

#### Scenario: 筛选写入 URL

- **WHEN** 用户选择 `window=monthly` 与 `language=Python`
- **THEN** 地址栏查询参数包含这两个条件，复制该链接在新标签页打开后筛选状态一致

#### Scenario: 清除筛选

- **WHEN** 用户点击「清除筛选」
- **THEN** 所有筛选恢复默认值（窗口 weekly、其他为空），URL 中的对应参数被移除

### Requirement: 仓库详情

系统 SHALL 在点击榜单行或图表数据点时打开详情面板，展示仓库描述、语言、star/fork/issue 数、创建时间、最近推送时间、topics、窗口增量与历史趋势，并提供跳转到 GitHub 的链接。

#### Scenario: 从榜单打开

- **WHEN** 用户点击榜单第 3 行的仓库
- **THEN** 详情面板打开并展示该仓库，且不丢失当前筛选与滚动位置

#### Scenario: 数据字段缺失

- **WHEN** 仓库缺少描述或 license
- **THEN** 对应字段显示「暂无」占位，面板其余内容正常展示

### Requirement: 加载与错误状态

系统 SHALL 在数据请求期间展示骨架屏；请求失败时 MUST 展示错误说明、重试按钮与上次成功时间（若存在），且页面其余部分保持可用。

#### Scenario: 首次加载

- **WHEN** 页面首次打开且数据尚未返回
- **THEN** 图表区域显示与最终布局同尺寸的骨架屏，避免布局跳动

#### Scenario: 请求失败

- **WHEN** 榜单接口返回错误且无缓存
- **THEN** 榜单区域显示错误提示与「重试」按钮，点击后重新发起请求

### Requirement: 数据时效提示

系统 SHALL 在工具栏展示数据最后更新时间与数据来源；当数据被标记为 `stale` 时 MUST 显示醒目的过期提示，说明正在展示缓存数据。当快照覆盖天数不足以支撑当前时间窗口时，系统 MUST 在增量说明中写明「快照覆盖 N 天，该窗口精确增量需 M 天」，让用户理解 `—` 的来源。当候选池包含追踪池增量（`deltaSource=snapshot` 且来自全站追踪池）时，系统 MUST 说明这类增量来自本地快照、每天更新一次，避免用户误以为是实时数据。历史快照视图下 MUST NOT 展示实时时效提示，改为展示历史标识与快照日期。

#### Scenario: 数据过期

- **WHEN** 接口返回 `stale=true`
- **THEN** 工具栏出现「数据可能已过期 · 上次更新于 <时间>」的提示，且不阻塞页面交互

#### Scenario: 快照天数不足

- **WHEN** `coverageDays=3` 且当前窗口为 `monthly`（需要 30 天）
- **THEN** 增量说明中出现「快照覆盖 3 天，该窗口精确增量需 30 天」，且该提示不遮挡榜单

#### Scenario: 全站追踪池增量

- **WHEN** 榜单中存在来自追踪池的条目（`deltaSource=snapshot`）
- **THEN** 增量说明中写明「部分增量来自每日快照追踪池，最多每天更新一次」

#### Scenario: 历史视图

- **WHEN** 当前处于历史快照视图
- **THEN** 工具栏展示「历史快照 · <日期>」而不是实时更新时间与过期提示

#### Scenario: 快照天数充足

- **WHEN** 快照覆盖天数不小于当前窗口所需天数，且榜单中没有追踪池条目
- **THEN** 不出现覆盖率与追踪池提示，界面与变更前一致

### Requirement: 主题

系统 SHALL 支持亮色与暗色主题，默认跟随系统偏好，用户手动切换后 MUST 持久化选择并在下次访问时恢复。

#### Scenario: 切换主题

- **WHEN** 用户在暗色模式下点击切换为亮色
- **THEN** 页面与所有图表立即切换配色，刷新后仍保持亮色，且图表文字与背景对比度满足可读性要求

### Requirement: 历史快照视图

系统 SHALL 允许用户切换到历史快照视图。

- 工具栏 MUST 提供日期选择入口，选项来自可用快照日期列表；列表为空时 MUST 隐藏该入口。
- 选中历史日期后，榜单、KPI 与聚合 MUST 展示该日快照数据，并 MUST 显示「历史快照 · <日期>」标识与「返回实时」控件。
- 历史视图 MUST NOT 展示增量数字（一律显示 `—`），且 MUST 停用会写入数据的操作（手动快照触发）。
- 历史视图 MUST 在图表区说明「历史快照不含增量」，避免用户把空图误解为加载失败。
- 历史日期 MUST 同步到 URL（`date` 参数）；刷新或分享链接后视图保持一致。
- 点击「返回实时」MUST 移除 `date` 参数并回到当前榜单。

#### Scenario: 切换到历史

- **WHEN** 用户从日期选择中选择 `2026-12-09`
- **THEN** URL 增加 `date=2026-12-09`，页面顶部出现历史标识，榜单与 KPI 显示该日数据，增量列显示 `—`

#### Scenario: 返回实时

- **WHEN** 用户在历史视图中点击「返回实时」
- **THEN** `date` 参数被移除，页面恢复实时榜单与增量数字

#### Scenario: 没有历史

- **WHEN** 数据库尚无任何快照日期
- **THEN** 工具栏不显示日期选择入口，也不显示任何空白的历史控件

#### Scenario: 历史视图的写操作

- **WHEN** 用户在历史视图中点击「快照」按钮
- **THEN** 按钮处于禁用状态，不会触发写入

### Requirement: 历史视图禁用全部时间与深链回退

历史视图 MUST 禁用或隐藏「全部时间（all）」窗口选项；若采用禁用，MUST 通过提示说明历史快照不支持 `all`。深链同时包含 `date` 与 `window=all` 时，界面 MUST NOT 展示误导性空快照或进入错误态，SHOULD 自动回退到 `weekly` 并提示用户并清理 URL 中的 `window=all`。若服务端因历史 `all` 返回 400，界面 MUST 按同样方式回退提示而不是停留在错误页。

#### Scenario: 历史视图禁用全部时间

- **WHEN** 用户处于历史快照视图
- **THEN** 工具栏的「全部」时间窗口按钮处于禁用状态并带有不支持 `all` 的原因提示

#### Scenario: 历史深链包含全部时间

- **WHEN** 用户打开 `/?date=2026-12-09&window=all`
- **THEN** 页面自动按 `weekly` 窗口请求并展示该日周榜快照，提示用户已切换到「本周」，URL 中不再保留 `window=all`，且不展示空快照或错误态

### Requirement: 名次变化列的展示条件

系统 SHALL 仅在后端声明名次变化适用（`rankDeltaAvailable=true`）、当前为实时视图且没有生效中的语言、topic 或关键词筛选时展示榜单的「名次变化」列。名次变化不适用时（筛选生效、历史快照视图、`all` 窗口或其他维度）MUST 隐藏该列，且 MUST NOT 将 `rankDelta=null` 渲染为「新上榜」；当列可见且某条 `rankDelta=null` 时，界面显示「新上榜」。

#### Scenario: 筛选生效时隐藏名次变化列

- **WHEN** 用户在 `star-delta` 实时榜单中选择 `language=Go`
- **THEN** 榜单不再展示「名次变化」列，页面中不出现「新上榜」文案

#### Scenario: 无筛选且适用时展示

- **WHEN** 实时 `star-delta` 榜单处于 `weekly` 窗口且没有任何筛选，响应 `rankDeltaAvailable=true`
- **THEN** 表格展示「名次变化」列，上一周期不在榜的仓库显示「新上榜」

#### Scenario: 历史视图隐藏名次变化列

- **WHEN** 用户查看某个历史快照日期
- **THEN** 榜单不展示「名次变化」列

### Requirement: 语言筛选候选目录

系统 MUST 为语言筛选下拉维护一份不受当前 `language` 收窄的候选目录。该目录 MUST 与当前时间窗口、榜单维度、历史日期（若有）以及非语言筛选上下文（`topic`、`keyword`）对应：未选择语言时可由主请求响应填充；已选择语言或深链直接带 `language` 时 MUST 以同一上下文补拉一次不带 `language` 的请求。候选目录缓存 key MUST 至少包含 `window`、`dimension` 与 `date`（并包含 `topic`/`keyword`），补拉请求 MUST 携带当前 `dimension`（未指定时由服务端默认 `star-delta`），切换历史日期、维度或筛选上下文时 MUST NOT 复用另一上下文的旧目录。

#### Scenario: 历史日期的语言目录

- **WHEN** 用户在历史快照 `date=2026-12-09` 下选择 `language=Go`
- **THEN** 补拉的候选目录请求包含 `window` 与 `date=2026-12-09`，返回该历史日期的语言目录而不是今天或其他日期的目录

#### Scenario: 切换日期不复用旧缓存

- **WHEN** 用户先在实时视图获取了语言目录，再切换到另一个历史日期
- **THEN** 系统按包含新 `date` 的缓存 key 重新获取候选目录，不复用实时或旧日期的缓存结果

#### Scenario: 维度变化时目录与主请求口径一致

- **WHEN** 用户在 `dimension=new-repos` 下选择 `language=Go`
- **THEN** 补拉的候选目录请求包含 `dimension=new-repos`，且缓存 key 与 `star-delta` 维度的目录区分开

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
