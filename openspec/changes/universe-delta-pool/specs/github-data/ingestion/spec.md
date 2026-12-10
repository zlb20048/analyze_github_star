# github-data/ingestion 增量规格：每日追踪池快照与增量预计算

## ADDED Requirements

### Requirement: 每日追踪池快照

系统 SHALL 在每日定时快照中额外维护一个「追踪池」：用 GitHub Search API 按总 star 降序分页获取 star 最高的仓库（查询限定 `stars:>5000`，`per_page=100`，最多 10 页，即上限 1000 个仓库），把元数据写入 `repos`、并按当天 UTC 日期写入 `snapshots`。该刷新 MUST 每个 UTC 日最多执行一次，且只允许通过定时任务或显式 `universe=1` 的手动快照触发。

#### Scenario: 定时任务刷新追踪池

- **WHEN** Cron 以 `window=daily` 触发快照
- **THEN** 系统在完成原有候选池快照后刷新追踪池，响应中的 `universe` 字段包含 `ok`、`requested`（计划页数）、`fetched`（实际取到的仓库数）与 `pages`（成功页数）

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
