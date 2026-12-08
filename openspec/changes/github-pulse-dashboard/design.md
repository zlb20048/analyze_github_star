# Design

## Context

当前目录为空，从零搭建。约束如下：

- GitHub 没有「历史 star 增量」官方 API：Trending 页面提供日/周/月增量，Search API 只提供当前值，精确历史只能靠自建快照或逐页拉取 stargazers。
- 未配置 token 时 REST API 限流为 60 次/小时；Search API 还有独立的更低配额。
- 数据源在境内网络下可达性正常（已实测 `github.com/trending` 与 `api.github.com` 均返回 200）。
- 目标是本地可运行、单用户、以视觉呈现为主的仪表盘，不追求全站统计精度。

## Goals / Non-Goals

**Goals:**

- 一个进程内同时提供页面、数据接口与定时快照能力，`npm run dev` 即可使用。
- 上游不可用或未配置 token 时，页面仍能展示上次成功数据并明确标注时效。
- 图表在数据不足时诚实表达，而不是画 0 值。

**Non-Goals:**

- 全站 GitHub 仓库的完整 star 统计（Search API 最多返回 1000 条，只能视为样本）。
- 用户体系、多租户、云端部署编排。
- 超过快照积累期的历史回填。

## Decisions

### D1. Next.js App Router 全栈单体

选择 Next.js（App Router）+ TypeScript：服务端路由可以直接调用 GitHub API，避免把 token 暴露到浏览器，也避免 CORS 与前端限流问题；服务端组件承载首屏数据，客户端组件只负责图表与交互。备选 Vite SPA + 独立后端被否决，因为需要维护两个进程且收益有限。

### D2. 图表使用 ECharts

需要雷达图、对数轴散点、面积图、排名变化图与热力图，ECharts 原生覆盖且主题能力强；Recharts 更轻但对雷达/对数轴/大数据量支持较弱。ECharts 通过按需引入（`echarts/core`）控制包体积。

### D3. 三类数据源与优先级

1. **Trending 解析**（cheerio）：提供 daily/weekly/monthly 的官方增量与仓库元数据，无需 token，是「最近一周 star 最多」的即时来源。
2. **Search API**：提供当前快照、语言/topic/新建仓库维度；按查询条件缓存，控制调用次数。
3. **SQLite 快照**：每天记录一次 star/fork/issue 与排名，用于真实增量、历史曲线与排名变化。

增量取值优先级：快照历史覆盖窗口 → 使用快照差值（`deltaSource=snapshot`）；否则使用 Trending 官方增量（`deltaSource=trending`）；两者都没有 → `insufficient`，不参与排序。

### D4. SQLite + 进程内缓存

使用 `better-sqlite3` 单文件数据库，零运维；表设计：

- `repos(full_name PK, owner, name, description, language, stars, forks, issues, created_at, pushed_at, license, topics, updated_at)`
- `snapshots(full_name, date, stars, forks, issues, window, rank, PRIMARY KEY(full_name, date))`
- `http_cache(key PK, payload, fetched_at, expires_at)`

进程内再加一层 LRU/TTL 缓存，减少 SQLite 读放大。备选 Postgres 对单用户场景过重。

### D5. 快照触发方式

提供 `npm run snapshot` 脚本与 `POST /api/snapshot` 接口，页面加载时若当天尚无快照则惰性触发一次（带防重入锁）。不在应用内内置常驻定时器，避免 dev 热重载重复启动；需要每日自动快照时由系统 cron 调用脚本。

### D6. 缓存与降级

- TTL：Trending 10 分钟、Search 6 小时、单仓库详情 1 小时。
- 失败时返回过期缓存并附 `stale=true` + `lastSuccessAt`；无缓存才返回错误。
- 上游并发上限 4，403/429 不重试或最多重试 1 次，读取 `x-ratelimit-remaining` 做提前节流。

### D7. 状态与 URL 同步

筛选状态放在 URL search params（`window`、`language`、`topic`、`q`、`dim`），由服务端组件读取并查询；客户端交互通过 `router.replace` 更新。这样刷新/分享可复现，也避免引入全局状态库。

### D8. 视觉系统

Tailwind CSS + CSS 变量定义明暗主题（`next-themes`，`class` 策略）；暗色为默认展示风格。配色使用中性底色 + 单一强调色（青绿/紫），图表色板固定 8 色并与主题联动。字体使用 `next/font` 加载 Geist Sans + Geist Mono，数字使用等宽字体保证对齐。

## Risks / Trade-offs

- **Trending 页面改版导致解析失效** → 解析器独立成模块，基于保存的 HTML fixture 写单测；失败时降级到 Search API 的「新建仓库」近似口径，并在界面提示数据源降级。
- **匿名限流 60 次/小时** → 所有读路径先查缓存；Search 请求按维度合并；提供 `.env.example` 说明配置 `GITHUB_TOKEN` 后刷新频率提升。
- **冷启动没有历史，趋势图与排名变化为空** → 用「历史数据积累中」占位，增量回退到 Trending，避免误导。
- **Search API 1000 条上限** → 榜单定位为「热门样本」，在页面脚注说明口径。
- **better-sqlite3 需要本地编译** → 若安装失败，回退到 `node:sqlite`（Node 22 内置）或 JSON 文件缓存；数据访问层做接口隔离，切换成本低。
- **快照时间不连续** → 计算增量时只使用窗口边界内实际存在的快照，并在响应中返回 `coverageDays` 供界面提示。

## Migration Plan

绿地项目，无迁移。上线步骤：`npm install` → `cp .env.example .env.local`（可选填 token）→ `npm run dev`。回滚即删除目录或 `git checkout`。

## Open Questions

- 是否需要部署到公网（影响是否加访问控制与持久化卷）。当前按本地使用设计，后续可单独变更处理。
