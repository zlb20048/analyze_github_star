# Proposal

## Why

GitHub 的 star 数是最直观的项目热度信号，但官方 REST API 只暴露「当前总数」，拿不到「最近一周新增了多少 star」。想回答「这周什么项目最火」「哪门语言在崛起」「哪些新仓库正在爆发」，只能逐个打开 Trending 页面或 star-history 人工比对。本变更提供一个聚合、可交互、可视化的仪表盘，把分散在多处的热度维度一次性呈现出来。

## What Changes

- 新增一个 Web 仪表盘应用（Next.js 全栈，本地可运行），默认暗色主题、图表优先的视觉风格。
- 新增数据采集层：
  - 解析 GitHub Trending 页面（since=daily/weekly/monthly），获得「今日 / 本周 / 本月新增 star」及仓库元数据；
  - 调用 GitHub Search API 获取仓库的当前 star、fork、issue、语言、topic、license、创建时间等快照字段；
  - 用 SQLite 持久化每日快照，支撑「真实增量曲线、排名变化、增速」等需要历史的数据。
- 新增榜单能力：时间窗口（今日 / 本周 / 本月 / 全部）× 维度（star 增量、新仓库、语言、topic、组织/作者）的排行与筛选。
- 新增可视化能力：增量排行榜、语言分布、star 分布直方图、仓库年龄 × star 散点、周趋势面积图、排名变化图、双仓库对比雷达图。
- 新增交互体验：全局筛选（时间窗口 / 语言 / topic / 关键词）、仓库详情抽屉、加载骨架、空态与错误态、响应式布局、明暗主题切换。
- 新增缓存与降级策略：SQLite + 内存 TTL 缓存；无 `GITHUB_TOKEN` 时降低刷新频率并给出提示；上游失败时返回上次成功数据。

## Capabilities

### New Capabilities

- `github-data/ingestion`：GitHub 数据采集、标准化、缓存与快照存储，含限流处理和降级策略。
- `dashboard/rankings`：按时间窗口与维度生成的榜单查询、排序、筛选与分页语义。
- `dashboard/visualizations`：各图表的数据契约与展示规则（何时展示、如何聚合、缺数据时如何表达）。
- `dashboard/experience`：页面布局、主题、筛选器、详情抽屉、加载/空态/错误态与响应式行为。

### Modified Capabilities

无。

## Impact

- 新增依赖：`next`、`react`、`tailwindcss`、`echarts`、`better-sqlite3`、`cheerio`（或等价解析库）。
- 外部依赖：`https://github.com/trending` 页面结构、`https://api.github.com/search/repositories`；Trending 无官方 API，页面改版会导致解析失效（需显式降级）。
- 配置：可选 `GITHUB_TOKEN`（未配置时匿名限流 60 次/小时；配置后 5000 次/小时）。
- 数据边界：只覆盖 Trending 榜单与 Search API 可检索到的仓库，不是全站 star 统计；「历史增量」从应用首次运行起累积，冷启动阶段以 Trending 官方增量为准。
