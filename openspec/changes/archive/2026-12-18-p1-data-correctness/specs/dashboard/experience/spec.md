# dashboard/experience 增量规格：名次变化列展示条件

## ADDED Requirements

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
