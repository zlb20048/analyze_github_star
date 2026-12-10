# Design

## 背景：为什么必须自己攒历史

GitHub 没有「star 增量」的官方接口：Search 只能按总 star 排序，Trending 只给 25 条且只覆盖近期创建的仓库。要回答「这一周全站谁涨得最多」，唯一可靠的做法是自己按天记录 star 数再做差。项目已经有 `snapshots` 表，缺的只是「被记录的仓库集合」和「差值预计算」。

被否掉的方案：

- **GitHub Events API 抓 WatchEvent**：`/events` 只保留最近 300 条、公共事件流一日数百万，抽样覆盖率极低，且字段不含仓库快照，无法做可靠排名。
- **第三方 star 历史服务（star-history 之类）**：需要额外依赖与密钥，可用性不受控。
- **请求时实时全表扫描算差值**：D1 免费额度按「读取行数」计费，追踪池 1000 仓 × 30 天 = 3 万行/次，30s 边缘缓存下一天几百次请求就会吃光额度，且首屏延迟不可控。

## 架构：一次写入、多次小读

```
Cron（daily 窗口，带 universe=1）
  ├─ 原有：Trending + Search → 候选池 → 写 snapshots / ranks → 补全元数据
  └─ 新增：追踪池刷新
        1. Search 分页取 top N（stars:>5000，sort=stars，10 页 × 100）
        2. upsertRepos + recordSnapshots(今天)
        3. 对 daily/weekly/monthly 各算一次「窗口内最早快照 → 今天」的差值
        4. 每个窗口取前 200 名写入 delta_ranks
请求路径（/api/rankings）
  └─ loadRepoPool 额外读「最近一次 delta_ranks（不早于昨天）」→ 合并进退候选池
```

把重活放在每次请求只发生一次的 Cron 上，请求路径只读一张按 `(date, window, rank)` 排列的小表。

## 决策一：追踪池规模 = 1000 仓，按总 star 取

- Search API 单次查询最多返回 1000 条结果（`per_page` 上限 100，最多 10 页），这既是免费能拿到的最大的「全站恒定截面」，也天然偏向最可能产生大增量的仓库。
- 只取总 star 高的仓库会漏掉小众暴涨，但这类仓库往往同时出现在 Trending 或「窗口内新建」的 Search 里，三条来源互补。
- `stars:>5000` 作为查询限定词是为了让 Search 结果集稳定且可缓存；阈值只影响第 10 页的边界，不改变「约 1000 条」的事实。

## 决策二：未配置 `GITHUB_TOKEN` 时只取 3 页

Search API 匿名限额是 10 次/分钟，10 页连续请求会立刻触顶并连带影响候选池的 Search。因此：

- 有 Token（5000 次/小时）：10 页全取。
- 无 Token：只取前 3 页（300 仓），并 `console.warn` 一次说明是配额原因。

判断方式沿用 `process.env.GITHUB_TOKEN`（Worker 里通过 Secret 注入），不额外探测配额。

## 决策三：增量预计算落表，而不是请求时计算

新表：

```sql
CREATE TABLE IF NOT EXISTS delta_ranks (
  date      TEXT NOT NULL,   -- 计算日（UTC）
  window    TEXT NOT NULL,   -- daily | weekly | monthly
  full_name TEXT NOT NULL,
  delta     INTEGER NOT NULL,
  stars     INTEGER NOT NULL, -- 计算时的总 star，方便排序兜底与展示
  PRIMARY KEY (date, window, full_name)
);
```

计算 SQL（每个窗口一次，参数为窗口起始日与今天）：

```sql
-- latest：每个仓库最新一天的快照；base：窗口内最早一天
WITH latest AS (
  SELECT full_name, stars, date FROM snapshots s
  WHERE date = (SELECT MAX(date) FROM snapshots WHERE full_name = s.full_name)
),
base AS (
  SELECT full_name, stars, MIN(date) AS date FROM snapshots
  WHERE date >= ? GROUP BY full_name
)
SELECT l.full_name, l.stars - b.stars AS delta, l.stars
FROM latest l JOIN base b ON b.full_name = l.full_name
WHERE l.date = ? AND b.date < l.date AND b.date <= ?
ORDER BY delta DESC LIMIT 200;
```

- `l.date = 今天` 保证只统计今天仍在追踪池里的仓库，已掉出追踪池的仓库不会带着旧值混进来。
- `b.date <= 窗口上界`（今天 - 窗口天数 + 1）沿用 `computeDelta` 的「覆盖窗口」判据，避免用 1 天的差值冒充 7 天。
- 结果只保留正增量：跌榜不是本产品要回答的问题，负值会挤占榜位。

## 决策四：新鲜度 = 不早于昨天

请求路径读取「`SELECT MAX(date) FROM delta_ranks`」：

- 若该日期 `>= 昨天`：合并进候选池。一天一次刷新意味着早上 8 点看到的还是昨天的增量榜，这是可接受的（提示条会说明），也是「不阻塞首屏」的代价。
- 若更早：视为过期，**不合并**。宁可退回当前的小池子，也不要让用户以为看到的是「此刻的全站增量」。过期时日志 warn 一次。

## 决策五：合并规则与口径优先级

- 合并发生在 `loadRepoPool` 内、`matchesFilters` 之前，因此语言/主题/关键词筛选对追踪池条目同样生效。
- 追踪池条目只补「池子里没有的仓库」；已有条目保留 Trending 的实时 star 与官方增量（Trending 的增量是 24h/7d 精确值，比我们按天差分更准）。
- 追踪池条目带 `precomputedDelta` 与 `deltaSource='snapshot'`。`computeDelta` 对新参数不做特殊分支：调用方若拿到预计算值就直接使用，否则走原有「快照历史 → Trending → insufficient」链路。这样 `build-ranking` 的纯函数接口保持不变，只是多了一个可选输入。
- `all` 窗口不参与：该窗口按总 star 排序，追踪池天然已经在 Search 结果里。

## 数据保留

- `delta_ranks`：保留 14 天（每日写入 ≤ 600 行，保留量 ≤ 8400 行）。
- `snapshots`：追踪池仓库保留 120 天，超出部分按 `full_name IN (追踪池)` 删除。**不删候选池仓库**（详情抽屉的趋势图与历史榜单依赖它们，且量本来就小）。

清理在追踪池刷新成功后顺带执行，失败只 warn。

## 失败与降级

| 场景 | 行为 |
| --- | --- |
| 追踪池 Search 某页失败 | 保留已取到的页，记录 warn；页数不足只影响覆盖广度 |
| 追踪池全部失败 | 不写快照、不重算增量榜，`SnapshotResult.universe` 标记 `ok:false`；快照整体仍成功 |
| 预计算写入失败 | 记录 warn；`delta_ranks` 保持上次内容（可能过期 → 请求路径按新鲜度规则忽略） |
| 请求路径读 `delta_ranks` 失败 | 记录 warn，候选池退回原行为，仪表盘不受影响 |

## 测试策略

- 纯函数/DB 层：增量预计算 SQL 用注入的 better-sqlite3 驱动验证（覆盖窗口、只取正增量、`l.date = 今天` 过滤、排序截断）。
- service 层：追踪池条目合并且不覆盖 Trending 条目、`precomputedDelta` 参与排序、过期增量榜被忽略、读表失败降级。
- 采集层：分页取 top repos 的无 Token 页数上限、单页失败降级、`enriched` 与 `universe` 字段并存。
- 端到端：`POST /api/snapshot?universe=1` 后 `/api/rankings` 能出现 `deltaSource='snapshot'` 且不在 Trending 的条目（本地用 mock 上游不易复现，改为断言接口字段存在与不报错）。
