# dashboard/rankings 增量规格：历史 all 窗口处理

## MODIFIED Requirements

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

## ADDED Requirements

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
