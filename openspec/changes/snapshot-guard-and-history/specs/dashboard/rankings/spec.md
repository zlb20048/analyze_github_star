# Spec Delta

## ADDED Requirements

### Requirement: 历史日期查询

系统 SHALL 支持通过 `date=YYYY-MM-DD` 查询该 UTC 自然日已落库的榜单快照，并在响应中回显 `snapshotDate` 与 `historical=true`。历史查询下每条仓库的 star/fork/issue 与名次 MUST 取自该日快照，`delta` MUST 为 `null` 且 `deltaSource` MUST 为 `insufficient`。维度、筛选与 `limit` MUST 继续可用，规则与实时查询一致。

#### Scenario: 查询已落库日期

- **WHEN** 请求 `date=2026-12-09&window=weekly`
- **THEN** 返回该日周榜的仓库与名次，`snapshotDate=2026-12-09`、`historical=true`，每条 `delta` 为 `null`

#### Scenario: 日期无快照

- **WHEN** 请求一个从未采集的日期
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
