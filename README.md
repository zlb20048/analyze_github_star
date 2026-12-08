# GitHub Pulse · GitHub 热度仪表盘

一个本地优先的 GitHub 仓库热度仪表盘：聚合 GitHub Trending 与 Search API，按「今日 / 本周 / 本月 / 全部」查看 star 增量、语言分布、Star 区间、仓库年龄与历史趋势，并把每次采集写成 SQLite 快照，逐步积累出精确的增量历史。

- **零外部服务**：数据落在本地 `data/pulse.db`（SQLite），无需数据库运维。
- **增量口径可解释**：快照差值 > Trending 官方增量 > 数据不足，界面会明确标注「官方」徽标或「—」。
- **完整交互**：URL 可复现筛选、仓库详情抽屉、明暗主题、骨架屏 / 错误重试 / 空态 / 过期提示。

## 技术栈

| 层 | 选型 |
| --- | --- |
| 框架 | Next.js 16（App Router、Turbopack）+ React 19 + TypeScript（strict） |
| 样式 | Tailwind CSS 4（`@theme` 语义 token）+ 自定义玻璃卡片 / 渐变视觉 |
| 图表 | ECharts 6（按需引入，随主题切换配色） |
| 数据 | better-sqlite3（WAL 模式）+ zod 参数校验 |
| 采集 | GitHub Trending HTML（cheerio 解析）+ GitHub REST Search API |
| 字体 / 主题 | next/font（Geist / Geist Mono）+ next-themes |

## 快速开始

要求 **Node.js 20.9+（推荐 22 LTS）**。`better-sqlite3` 含原生模块，升级 Node 主版本后需要重新 `npm install`。

```bash
# 1. 安装依赖
npm install

# 2. 可选：配置 GitHub Token（不配置也能跑，只是配额更低）
cp .env.example .env
# 编辑 .env，填入 GITHUB_TOKEN=ghp_xxx

# 3. 启动开发服务器（默认 http://localhost:3000）
npm run dev

# 4. 生产构建与启动
npm run build
npm run start

# 5. 单元测试（增量计算、聚合、图表数据转换）
npm test
```

首次打开页面时数据库为空，页面会自动静默写入一次当日快照；也可以在右上角点「快照」手动触发。历史趋势需要至少 2 天的快照才会出现曲线。

### 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `GITHUB_TOKEN` | 否 | GitHub Personal Access Token（无需任何 scope，公开数据只读即可）。不配置时 GitHub API 配额为 60 次/小时、Search API 10 次/分钟；配置后提升到 5000 次/小时、Search 30 次/分钟。 |

`.env` / `.env.local` 会被 Next.js 自动加载；**命令行脚本不会自动读取**，用 cron 跑快照时需要显式注入（见下文）。数据库路径固定为 `data/pulse.db`，无需配置。

## 数据口径

每条仓库的窗口增量按以下优先级计算（`src/lib/rankings/compute.ts`）：

1. **快照差值（`snapshot`）**：本地快照覆盖了整个窗口（最早快照日期 ≤ 窗口起始日），用 `当前 star - 窗口起始 star` 计算，最准确。
2. **Trending 官方增量（`trending`）**：快照历史不足时，使用 GitHub Trending 页面给出的「stars today / this week / this month」，界面显示「官方」徽标。
3. **数据不足（`insufficient`）**：两者都没有时 `delta = null`，界面显示「—」而不是 0，避免把「不知道」误读成「没增长」。

`all` 窗口表示累计 Star，不做增量计算（`delta` 恒为 `null`），榜单按当前 star 降序。`coverageDays` 表示快照已覆盖的天数，不足窗口长度时页面顶部会提示「历史数据积累中」。

### 快照表结构（SQLite）

```sql
repos (full_name PK, owner, name, description, language, stars, forks, issues,
       created_at, pushed_at, license, topics JSON, updated_at)

snapshots (full_name, date, stars, forks, issues, PRIMARY KEY(full_name, date))

ranks (date, window, full_name, rank, PRIMARY KEY(date, window, full_name))

http_cache (key PK, payload, fetched_at, expires_at)
```

同一天重复写入只会覆盖当天记录（幂等），`ranks` 用于计算 `rankDelta`（名次涨跌）。

## API 一览

所有接口均为 Node.js 运行时，禁用静态缓存。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/rankings` | 榜单主接口。参数：`window=daily\|weekly\|monthly\|all`（默认 `weekly`）、`dimension=star-delta\|new-repos\|language\|topic\|owner`（默认 `star-delta`）、`language`、`topic`、`keyword`、`limit`（默认 20，收敛到 1–50）。返回 `DashboardData` + `total` / `limit` / `windowLabel` / `deltaSource` / `deltaSources`。非法 `window` / `dimension` 返回 400。`degraded`（`boolean`）为 `true` 表示 Trending 与 Search 两条上游全部失败，此时 `updatedAt` 为空字符串；与 `stale`（是否用了过期缓存）是两个独立字段。 |
| GET | `/api/repos/[...slug]` | 仓库详情，`slug = owner/name`，可选 `window`。返回 `{ fullName, repo, window, history, delta, deltaSource }`；不存在返回 404。 |
| GET | `/api/history` | 快照序列。参数：`fullName=owner/name`、`days`（1–365，默认 30）。无快照返回 `points: []` 而非报错。 |
| POST | `/api/snapshot` | 抓取并写入快照。请求体可空或 `{ "window": "weekly" }`，默认 `weekly`。成功返回 `{ ok:true, window, date, repos, snapshots, sources }`；仅同源请求允许，跨站 `Origin` 返回 403；两条上游全部失败返回 503 `{ ok:false, error, sources }`；按 window 隔离的进程内防重入（不同窗口互不阻塞）。 |

示例：

```bash
curl 'http://localhost:3000/api/rankings?window=weekly&dimension=star-delta&limit=5'
curl 'http://localhost:3000/api/repos/vercel/next.js?window=monthly'
curl 'http://localhost:3000/api/history?fullName=vercel/next.js&days=30'
curl -X POST 'http://localhost:3000/api/snapshot' -H 'Content-Type: application/json' -d '{"window":"weekly"}'
```

## 定时快照（cron）

`npm run snapshot` 复用与 `POST /api/snapshot` 相同的 service 逻辑：

```bash
npm run snapshot                        # 依次抓取 daily / weekly / monthly
npm run snapshot -- --window=weekly     # 只抓 weekly
npm run snapshot -- --window=daily,weekly
```

建议每天至少跑一次（快照日期为 UTC 日期）。crontab 示例（每 6 小时一次）：

```cron
0 */6 * * * cd /work/project/python_project/github_project && set -a && . ./.env && set +a && npm run snapshot >> /tmp/github-pulse-snapshot.log 2>&1
```

没有 `.env` 时把 `set -a && . ./.env && set +a` 换成 `GITHUB_TOKEN=ghp_xxx` 直接写在命令前。脚本成功退出码 0、失败 1，便于监控。

## 目录结构

```
src/
  app/
    layout.tsx            # 字体、metadata、ThemeProvider
    globals.css           # Tailwind 4 token、亮暗变量、玻璃卡片/骨架屏动画
    page.tsx              # 首页（Suspense 边界）
    api/                  # rankings / repos / history / snapshot 路由
  components/
    charts/               # ECharts 图表与纯函数转换层（不可变契约）
    dashboard/            # 工具栏、KPI、筛选、图表网格、榜单、抽屉、状态
    ui/                   # 内联 SVG 图标、主题切换
  lib/
    github/               # Trending 解析、Search 客户端、请求头与限流
    cache/                # 内存 + SQLite HTTP 缓存
    db/                   # better-sqlite3 连接与建表
    rankings/             # 数据组装、增量计算、聚合与排序
    types.ts / utils.ts   # 共享类型与格式化工具
scripts/snapshot.ts       # 命令行快照入口
openspec/                 # 需求规格与任务清单
data/pulse.db             # 运行后自动创建（已被 .gitignore 忽略）
```

## 常见问题

**Q：页面能打开但图表是空的 / 提示数据不足？**
首次运行数据库没有历史快照，只能依赖 Trending 的官方增量；`all` 窗口则完全依赖 Search。先点「快照」或运行 `npm run snapshot`，连续积累 2 天以上后趋势曲线与精确增量才会出现。

**Q：遇到 GitHub API 限流（403 / 429）怎么办？**
未配置 Token 时配额很低（60 次/小时）。在 `.env` 中设置 `GITHUB_TOKEN` 后重启即可提升到 5000 次/小时。接口会把限流视为上游失败并降级为缓存 / 空数据，页面显示 stale 提示而不是崩溃。

**Q：Trending 页面解析失败会怎样？**
GitHub 偶尔会调整 Trending 的 HTML 结构。解析失败时该数据源被标记为不可用，接口降级使用 Search 结果与已有快照，不会返回 500；可查看服务端日志中的 `[trending]` 报错。

**Q：`better-sqlite3` 安装或构建失败？**
确认 Node 版本为 20/22 LTS，然后删除 `node_modules` 重新 `npm install`；切换 Node 主版本后必须重装原生模块。生产构建已通过 `next.config.ts` 的 `serverExternalPackages` 排除该模块的打包。

**Q：端口 3000 被占用？**
`npm run dev -- -p 3939` 或 `npm run start -- -p 3939`。

**Q：数据会提交到 Git 吗？**
不会。`data/*.db`、`.env`、`.next` 均在 `.gitignore` 中；快照只存在本地。
