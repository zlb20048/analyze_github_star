# github-data/ingestion 增量规格：同日快照重跑替换名次

## MODIFIED Requirements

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

### Requirement: 每日追踪池快照

系统 SHALL 在每日定时快照中额外维护一个「追踪池」：用 GitHub Search API 按总 star 降序分页获取 star 最高的仓库（查询限定 `stars:>5000`，`per_page=100`，最多 10 页，即上限 1000 个仓库），把元数据写入 `repos`、并按当天 UTC 日期写入 `snapshots`。该刷新 MUST 每个 UTC 日最多执行一次，且只允许通过定时任务或显式 `universe=1` 的手动快照触发。

#### Scenario: 定时任务刷新追踪池

- **WHEN** Cron 以 `window=daily` 触发快照
- **THEN** 系统先刷新追踪池（写入当天追踪池快照与 `delta_ranks`），再构建候选池并计算、写入原有候选池快照名次，使当日 `ranks` 与随后实时榜单读取同一版增量榜；响应中的 `universe` 字段包含 `ok`、`requested`（计划页数）、`fetched`（实际取到的仓库数）与 `pages`（成功页数）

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
