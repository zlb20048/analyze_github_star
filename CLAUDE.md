# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目概览

GitHub Pulse 是一个本地优先的 GitHub 仓库热度仪表盘：抓取 GitHub Trending 页面与 Search API，按今日/本周/本月/全部展示 star 增量、语言与 topic 分布、Star 区间、仓库年龄，并把每次采集写入本地 SQLite 快照，用于逐步积累精确的增量历史。单用户、无鉴权、无外部数据库。

## 常用命令

```bash
npm run dev          # 开发服务器（默认 3000，可用 -- -p 3939 换端口）
npm run build        # Turbopack 生产构建
npm run start        # 运行生产构建
npm test             # vitest 全量（6 个文件 / 99 用例）
npx tsc --noEmit -p .  # 类型检查（提交前必跑）
npm run snapshot     # 采集并写入快照，默认 daily/weekly/monthly
npm run snapshot -- --window=weekly   # 只跑单个窗口
```

单个测试文件 / 单个用例：

```bash
npx vitest run src/lib/rankings/compute.test.ts
npx vitest run src/lib/rankings/compute.test.ts -t "快照覆盖窗口"
```

OpenSpec（变更管理，见 `openspec/changes/github-pulse-dashboard/`）：

```bash
openspec validate github-pulse-dashboard --strict
openspec archive github-pulse-dashboard   # 归档前必须通过 tsc / test / build
```

## 数据流（理解代码的关键路径）

```
GitHub Trending HTML ──cheerio──► src/lib/github/trending.ts ─┐
                                                              ├─► withCache（内存+SQLite http_cache）
GitHub Search API ──────────────► src/lib/github/search.ts ───┘
                                                              │
                          src/lib/rankings/service.ts ◄───────┘
                          ├─ 合并候选池 → getSnapshotHistory → computeDelta
                          ├─ matchesFilters → sortRanked / aggregate*
                          └─ 写 repos / snapshots / ranks（快照时）
                                                              │
                    src/app/api/{rankings,repos,history,snapshot}
                                                              │
             src/components/dashboard/DashboardView.tsx（客户端 URL 状态机）
                                                              │
      src/components/charts/*（纯 props 展示，内部不发请求）
```

### 增量口径（最容易被改坏的规则）

`src/lib/rankings/compute.ts` 的 `computeDelta` 三档优先级：

1. **snapshot**：本地快照覆盖整个窗口才算数——`history.length >= 2` 且最早快照日期 `<= daysAgo(days-1)`。只有 1~2 天的数据不能冒充「本周增量」。
2. **trending**：Trending 页面自带的官方增量（today / this week / this month）。
3. **insufficient**：两者都没有，或 Trending 解析失败。UI 必须显示 `—`，**不能显示 0**，也不得参与 `delta` 排序。

`TrendingEntry.delta` 与 `RankedRepo.delta` 的类型是 `number | null`：`null` 表示「没有数据」，`0` 是合法的真实增量，两者绝不能混用（`parseTrendingHtml` 解析失败时必须保留 `null`，不能 `?? 0`）。

`all` 窗口没有增量概念，恒为 `insufficient`，按当前 star 排序。

`rankDelta`（排名升降）来自 `ranks` 表的上一周期同日期记录，正数表示排名上升；只有连续多日跑快照后才会出现非空值；**筛选（language/topic/keyword）生效时恒为 `null`**——筛选后 items 下标与未筛选的全局 `ranks` 表口径不可比，不能强行计算。

### 缓存与限流

- 所有上游请求都必须经过 `src/lib/cache/index.ts` 的 `withCache(key, ttl, loader)`：两级缓存（进程内 + SQLite `http_cache`）、并发去重、失败时回退 stale 旧数据。**不要在业务代码里直接 `fetch` GitHub**。
- TTL：Trending 10 分钟，Search 6 小时。匿名 GitHub API 配额仅 60 次/小时，Search 更严。
- `GITHUB_TOKEN`（`.env`，可选）把配额提到 5000/h，并让 Search 结果更稳定。
- Trending 是 HTML 抓取，页面改版会解析失败：`parseTrendingHtml` 返回空时 `fetchTrending` 抛错以触发 stale 降级。fixture 在 `src/lib/github/__fixtures__/trending-weekly.html`（2026-12-08 真实结构），改解析器后应重新抓取比对。

### 数据库（`src/lib/db/index.ts`，文件 `data/pulse.db`，已 gitignore）

| 表 | 主键 | 作用 |
| --- | --- | --- |
| `repos` | `full_name` | 仓库最新元数据（stars/forks/topics/created_at…） |
| `snapshots` | `(full_name, date)` | 每日 star 快照，增量计算的唯一可信来源 |
| `ranks` | `(date, window, full_name)` | 每日各窗口的榜单序位，用于 rankDelta |
| `http_cache` | `key` | 上游响应缓存（含过期时间与 stale 回退） |

同一天重复写入是幂等的（upsert / 唯一键）。`upsertRepos(repos, { partial })`：仅在 Trending 命中、未被 Search 合并的仓库用 `partial:true` 写入——`created_at/pushed_at/license` 用 `COALESCE(excluded.x, repos.x)` 不覆盖已有真实值，`topics/issues` 仅在新值非空/非零时覆盖，避免 Trending 的占位值（`createdAt:null` 等）冲掉之前由 Search 详情页回填的真实元数据；stars/forks/language/description 任何模式下都直接覆盖为最新值。`POST /api/snapshot` 的进程内防重入是按 window 隔离的 `Map<TimeWindow, Promise>`，不同窗口互不阻塞/复用。WAL 模式，原生模块 `better-sqlite3` 依赖 `next.config.ts` 里的 `serverExternalPackages`，不要移除。

## API 契约

- `GET /api/rankings?window=&dimension=&language=&topic=&keyword=&limit=` → `DashboardResult`（`DashboardData` + `total/limit/windowLabel/deltaSource/deltaSources`），定义在 `src/lib/rankings/service.ts`。非法 `window`/`dimension` → 400 并回显合法值；`limit` 收敛到 [1,50]，默认 20；筛选为 AND、大小写不敏感。`DashboardData.degraded`（必填 `boolean`）为 `true` 表示 Trending 与 Search 两条上游**全部**失败（含缓存也救不回）——此时 `updatedAt` 为空字符串，前端必须渲染错误态而不是伪装成「实时空数据」；只要有一条上游成功就是 `false`，与 `stale`（是否在用过期缓存）是两个独立维度。
- `GET /api/repos/[...slug]`（slug = `owner/name`）→ `{ fullName, repo, window, history, delta, deltaSource }`，未收录返回 404。
- `GET /api/history?fullName=&days=` → `{ fullName, days, points }`，无快照返回空数组。
- `POST /api/snapshot` → 仅 POST；跨站请求（`Origin` 与 `Host` 不一致）→ 403 `{error}`；两条上游全部失败 → 503 `{ok:false, error, sources}`；其余失败 → 500 `{error, detail}`；成功 → 200 `{ok:true, window, date, repos, snapshots, sources}`。响应体形状因状态码而异，消费方必须先判状态码再读字段（`SnapshotResponse` 类型全部字段可选）。

`GET /api/rankings` 上游失败一律降级（优先用缓存 stale 数据，否则空数据集）但仍返回 200（只有参数错误才是 400），用 `degraded`/`stale` 两个字段表达降级程度；`POST /api/snapshot` 语义不同——它要把采集结果写入数据库，两条上游全失败时没有数据可写，因此直接 503 而不是假装成功。

## 前端结构

- `src/app/page.tsx` 是服务端壳，只负责 `<Suspense>` + 字体/metadata；`src/components/dashboard/DashboardView.tsx` 是唯一的客户端状态机，持有 `window/dimension/language/topic/keyword` 并**全部同步到 URL search params**（刷新、复制链接可复现状态）。
- 图表组件在 `src/components/charts/`，**纯展示**：只通过 props 接收数据，不 fetch、不读全局状态；空数据渲染空态（`ChartEmpty`），不画零值图形。数据转换纯函数在 `transforms.ts`，有单测。
- `Chart.tsx` 统一封装 ECharts 按需引入、明暗主题 token、`ResizeObserver` 与 `dispose()`；新增图表类型时在这里补充按需 import，不要整体引入 `echarts`。
- 详情抽屉 `RepoDrawer.tsx` 自行请求 `/api/repos/...` 绘制 `TrendAreaChart`；打开/关闭不得丢失筛选与滚动位置。

## 项目约定

- **所有代码注释与 JSDoc 使用简体中文**，注释解释「为什么」而非复述代码；导出的组件/函数必须有文档注释。用户可见文案中文，标识符英文。
- 无新依赖偏好：图标为内联 SVG，样式只用 Tailwind 4 的 `@theme` token（`src/app/globals.css`），不引入 UI 库。
- 根目录 `AGENTS.md` 由 `next dev`/`next build` 自动生成并会重写，不要手改或删除。
- 修改数据口径或 API 契约时，同步更新 `openspec/changes/github-pulse-dashboard/specs/`、`README.md` 与对应单测；`service.test.ts` 用 `vi.hoisted` mock 掉了 db 与两个上游模块，新增逻辑要保持零真实网络请求。

## 开发环境陷阱（踩过，务必记住）

- **必须用 `http://localhost:3000` 访问，不要用 `127.0.0.1` / 局域网 IP / 端口转发域名。** Next 16 的 dev server 默认只放行 `Origin` 为 `localhost`、`*.localhost` 的请求（实现见 `node_modules/next/dist/server/lib/router-utils/block-cross-site-dev.js`），其他来源访问 `/_next/*` 会被打断，HMR 的 WebSocket 直接被拒（raw socket 被 `end('Unauthorized')`，抓包表现为非法 HTTP 响应）。后果极具迷惑性：页面 HTML 与静态 chunk 都返回 200，但 Turbopack 客户端永远不完成引导、React 不水合，于是**永远停在服务端渲染出来的骨架屏**——没有任何 `/api` 请求发出，控制台也没有 `[HMR] connected`。判断方法：正常加载时控制台一定有 `[HMR] connected`。`next.config.ts` 里的 `allowedDevOrigins` 已预置 `127.0.0.1` 等常用入口，改用其它主机名/域名时需自行添加并**重启** dev server（配置热更新不生效）。
- **不要在 `next dev` 运行期间执行 `npm run build`**：两者共用 `.next`，生产构建会重写 dev server 的 chunk 与 manifest，可能让运行中的 dev server 变成「chunk 200 但不水合」的坏状态。要验证生产构建，先停 dev server，构建完再重启。
- 本机出网经系统代理（`HTTP_PROXY` / `NODE_USE_ENV_PROXY=1`），Node 22 undici 的 `EnvHttpProxyAgent` 对 `AbortSignal` 的支持不完整，因此 `src/lib/github/client.ts` 用 `Promise.race` 做了独立硬超时兜底，抓取一律走 `ghFetch` / `rawFetch`，**禁止直接裸 `fetch()` 访问外网**。

