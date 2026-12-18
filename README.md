# GitHub Pulse · GitHub 热度仪表盘

一个 GitHub 仓库热度仪表盘：聚合 GitHub Trending 与 Search API，按「今日 / 本周 / 本月 / 全部」查看 star 增量、语言分布、Star 区间、仓库年龄与历史趋势，并把每次采集写成快照，逐步积累出精确的增量历史。

- **一条命令上线**：部署形态是 Cloudflare Workers + D1（`@opennextjs/cloudflare`），本地开发用 miniflare 提供的本地 D1，无需自建数据库。
- **增量口径可解释**：快照差值 > Trending 官方增量 > 数据不足，界面会明确标注「官方」徽标或「—」。
- **全站追踪池**：每日按总 star 取前 1000 个仓库写入快照，并用本地差分预计算全站增量榜；这样即使老仓库不在 Trending、也不是窗口内新建，其暴涨仍能进入榜单。
- **完整交互**：URL 可复现筛选、仓库详情抽屉、明暗主题、骨架屏 / 错误重试 / 空态 / 过期提示。
- **历史回看**：快照按天积累后，工具栏可直接选择历史日期回看当日榜单（历史视图不显示增量、禁用写入快照，且不支持「全部时间」窗口；历史模式禁用该选项，深链带 `window=all` 会自动回退到本周并提示）。

## 技术栈

| 层 | 选型 |
| --- | --- |
| 框架 | Next.js 16（App Router、Turbopack）+ React 19 + TypeScript（strict） |
| 样式 | Tailwind CSS 4（`@theme` 语义 token）+ 自定义玻璃卡片 / 渐变视觉 |
| 图表 | ECharts 6（按需引入，随主题切换配色） |
| 数据 | Cloudflare D1（SQLite 方言）+ zod 参数校验 |
| 部署 | Cloudflare Workers（OpenNext）+ D1 + Cron Triggers |
| 采集 | GitHub Trending HTML（cheerio 解析）+ GitHub REST Search API；每日另按 star 取前 1000 仓刷新追踪池快照 |
| 字体 / 主题 | next/font（Geist / Geist Mono）+ next-themes |

## 快速开始

要求 **Node.js 20.9+（推荐 22 LTS）**。本地开发不需要 Docker、不需要自建数据库：`@opennextjs/cloudflare` 会在 `next dev` 启动时用 miniflare 拉起一个本地 D1（数据文件在 `.wrangler/`，已 gitignore）。

```bash
# 1. 安装依赖
npm install

# 2. 可选：配置 GitHub Token（不配置也能跑，只是配额更低）
cp .env.example .env
# 编辑 .env，填入 GITHUB_TOKEN=ghp_xxx

# 3. 启动开发服务器（默认 http://localhost:3000）
npm run dev

# 4. 本地跑真实 Worker 运行时（构建 OpenNext 产物 + wrangler dev，含本地 D1）
npm run preview

# 5. 单元测试（增量计算、聚合、图表数据转换、快照名次一致性、接口鉴权/限流、错误脱敏、仓库名校验、Cron 编排与脚本参数）
npm test

# 6. 端到端冒烟（首屏出数据、切窗口、筛选、详情抽屉、历史快照视图与历史 all 深链）
npm run test:e2e
# 想直接验证线上部署：E2E_BASE_URL=https://<worker>.workers.dev npm run test:e2e
```

首次打开页面时数据库为空（空库会在第一次访问时自动建表），页面会自动静默写入一次当日快照；也可以在右上角点「快照」手动触发。历史趋势需要至少 2 天的快照才会出现曲线。

### 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `GITHUB_TOKEN` | 否 | GitHub Personal Access Token（无需任何 scope，公开数据只读即可）。不配置时 GitHub API 配额为 60 次/小时、Search API 10 次/分钟；配置后提升到 5000 次/小时、Search 30 次/分钟。 |
| `SNAPSHOT_TOKEN` | 线上必填 | `/api/snapshot` 的共享令牌（`Authorization: Bearer` 或 `x-snapshot-token`）。本地开发（显式非生产运行时或本地 Host）未配置时放行并打印一次警告；生产环境（`NEXTJS_ENV=production` 或 `NODE_ENV=production`，两者均未设置时也按生产处理；且 Host 严格解析后非 `localhost`/`*.localhost`/`127.0.0.1`/`::1`，缺失或畸形 Host 视为非本地）未配置时 fail-closed 返回 503。未配置时（无论环境）`/api/health` 的 `warnings` 都会给出 `SNAPSHOT_TOKEN_MISSING` 告警。 |
| `ALLOW_INSECURE_SNAPSHOT` | 否 | 仅受控环境使用的逃生开关：设为 `1` 时允许生产环境在未配置 `SNAPSHOT_TOKEN` 时放行快照写入；不要在生产长期开启。 |
| `EXPOSE_ERROR_DETAIL` | 否 | 仅开发排查用：设为 `1` 且运行时被 `isProductionRuntime` 判定为非生产（仅显式 `development`/`test`；`NEXTJS_ENV`/`NODE_ENV` 任一为 `production`、两者未设置/空串或未知值都按生产处理）时，500/503 内部错误响应在 `{ error, requestId }` 之外附加原始 `detail`。生产环境即使误设也不会回显。 |

`.env` / `.env.local` 会被 Next.js 自动加载；浏览器请求链路上的代码在服务端执行，因此配置的是服务端变量。部署到 Cloudflare 时改用 `wrangler secret put GITHUB_TOKEN` 与 `wrangler secret put SNAPSHOT_TOKEN`（OpenNext 会把字符串绑定写进 `process.env`）。

**线上务必配置 Token**：Cloudflare 的出口 IP 是共享的，匿名配额（60 次/小时）很容易被别人用完，表现为频繁降级。

## 数据口径

每条仓库的窗口增量按以下优先级计算（`src/lib/rankings/compute.ts`）：

1. **快照差值（`snapshot`）**：本地快照覆盖了整个窗口（最早快照日期 ≤ 窗口起始日），用 `当前 star - 窗口起始 star` 计算，最准确。
2. **Trending 官方增量（`trending`）**：快照历史不足时，使用 GitHub Trending 页面给出的「stars today / this week / this month」，界面显示「官方」徽标。
3. **数据不足（`insufficient`）**：两者都没有时 `delta = null`，界面显示「—」而不是 0，避免把「不知道」误读成「没增长」。

`all` 窗口表示累计 Star，不做增量计算（`delta` 恒为 `null`），榜单按当前 star 降序；该窗口仅用于实时视图，历史快照视图不支持 `all`（Cron 与快照脚本只采集 `daily`/`weekly`/`monthly`）。`coverageDays` 表示快照已覆盖的天数，不足窗口长度时页面顶部会提示「历史数据积累中」。

### 快照表结构（D1 / SQLite 方言）

```sql
repos (full_name PK, owner, name, description, language, stars, forks, issues,
       created_at, pushed_at, license, topics JSON, updated_at)

snapshots (full_name, date, stars, forks, issues, PRIMARY KEY(full_name, date))

ranks (date, window, full_name, rank, PRIMARY KEY(date, window, full_name))

delta_ranks (date, window, full_name, delta, stars, PRIMARY KEY(date, window, full_name))

universe_members (full_name PK, last_seen_date)

http_cache (key PK, payload, fetched_at, expires_at)
```

同一天重复写入只会覆盖当天记录（幂等）；`ranks` 以 `(date, window)` 为单位整榜替换（先删后写，候选池缩小不残留旧名次），用于计算 `rankDelta`（名次涨跌）；`snapshots` 跨窗口共享、不随重跑删除。写入 `ranks` 的名次与实时榜单使用同一套增量计算与排序口径：写前把本次当前值作为当天快照点合并进历史，使写前计算与写入后实时查询等价（daily 仅有昨天一个点时也不会回退 Trending）；`universe=1` 时先刷新追踪池（覆盖当天 `delta_ranks`）再写快照名次，因此同一数据下两者顺序一致。单次快照语句按 50 条分块跨多个 batch，跨 batch 非原子：中途失败会留下部分当日名次与部分快照，重跑同日会幂等覆盖收敛。`delta_ranks` 保存追踪池按日预计算的各窗口增量榜（请求时只读这张小表，不做全表扫描）；每个窗口的写入是「先删后写」，跨 50 条 batch 非原子：中途失败会记录含 `date/window/rows` 的日志并抛错，该窗口可能暂时缺失或只含部分新行。`refreshUniverse` 在**任一窗口**预计算或写入失败时都不写刷新标记也不清理（部分失败仍返回 `ok: true` 并附 `failedWindows`，三个窗口全失败返回 `ok: false`），同日后续触发会重新抓取并完整覆盖收敛。追踪池刷新会把历史成员写入 `universe_members`，保留期清理（120 天）据此覆盖掉出当日名单的仓库，并用「同日是否存在 `ranks` 名次」保护候选池快照。追踪池刷新标记保存上次摘要（兼容旧版仅日期的标记）：同日去重返回上次摘要并带 `deduped: true`。

表结构由 `src/lib/db/driver.ts` 的 `SCHEMA_STATEMENTS` 在**首次访问时自动创建**（`CREATE TABLE IF NOT EXISTS`），不需要手动执行迁移；本地删除 `.wrangler/` 目录即清空本地库。

## API 一览

所有接口均为 Node.js 运行时，禁用静态缓存。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/rankings` | 榜单主接口。参数：`window=daily\|weekly\|monthly\|all`（默认 `weekly`）、`dimension=star-delta\|new-repos\|language\|topic\|owner`（默认 `star-delta`）、`language`、`topic`、`keyword`（去空白后长度 ≤ 64 且受各自字符集限制，非法返回 400）、`limit`（默认 20，收敛到 1–50）、`date=YYYY-MM-DD`（历史快照）。返回 `DashboardData` + `total` / `limit` / `windowLabel` / `deltaSource` / `deltaSources`。非法 `window` / `dimension` / `date` / 筛选参数返回 400；`date` 合法但当天没有快照返回 404。按客户端 IP 限流 120 次/60 秒（优先 `cf-connecting-ip`，否则 `x-forwarded-for` 首段；`rankings` 独立计数桶，与 `/api/repos` 互不挤占），超限返回 429 + `Retry-After`（进程内 per-isolate 计数，多实例下上限按实例数近似放大）。`degraded`（`boolean`）为 `true` 表示 Trending 与 Search 两条上游全部失败，此时 `updatedAt` 为空字符串；与 `stale`（是否用了过期缓存）是两个独立字段。`rankDeltaAvailable`（`boolean`）表示名次变化是否适用：仅实时、非 `all`、`star-delta`、无筛选且读取了历史名次时为 `true`（此时 `rankDelta=null` 表示新上榜），否则为 `false` 且 `rankDelta` 恒为 `null`（不适用，前端隐藏该列）。带 `date` 时响应中 `historical: true`、`snapshotDate` 为该日、所有 `delta` 为 `null`、`rankDeltaAvailable=false`（历史快照只存当日名次与总量，没有增量口径；`new-repos` 的窗口内新建以该 `date` 为锚点）。历史快照仅支持 `daily`/`weekly`/`monthly`：`date` 与 `window=all` 同时出现返回 400，`error` 为「历史快照不支持「全部时间（all）」窗口，请选择 daily、weekly 或 monthly」，`validWindows` 仅含 `daily`/`weekly`/`monthly`，且校验优先于「该日期没有快照」的 404（实时 `window=all` 不受影响）；界面在历史模式下禁用「全部」选项（带 `aria-disabled` 与原因 `title`），深链带 `window=all` 时自动回退到本周、toast 提示并清理 URL，若仍收到历史 all 的 400 也按同样方式回退而非进入错误态。 |
| GET | `/api/repos/[...slug]` | 仓库详情，`slug = owner/name`，可选 `window`。返回 `{ fullName, repo, window, history, delta, deltaSource }`；不存在返回 404。路径经统一规则校验（恰好两段；owner 按 GitHub 用户名规则：≤ 39、首尾非连字符、只允许字母数字与连字符；name ≤ 100 且允许 `[A-Za-z0-9_.-]+`，因此 `.github` 等点开头仓库名合法，但显式拒绝 `.`/`..` 点段），非法返回 400 且不触达数据库/上游；使用独立 `repos` 计数桶的 120 次/60 秒 IP 限流（429 + `Retry-After`），不与榜单接口互相挤占额度。 |
| GET | `/api/history` | 快照序列。参数：`fullName=owner/name`（复用同一仓库全名校验，非法返回 400）、`days`（1–365，默认 30）。无快照返回 `points: []` 而非报错。 |
| POST | `/api/snapshot` | 抓取并写入快照。`window` 可放查询串或请求体（查询串优先），默认 `weekly`；`universe=1` 时先刷新每日追踪池（按 star 取前 1000 仓写快照并重算当天增量榜，未配置 `GITHUB_TOKEN` 时只取 3 页），再基于刷新后的增量榜写入快照名次；带 `prune=1` 时顺带清理过期缓存（Daily Cron 用）。成功返回 `{ ok:true, window, date, repos, snapshots, sources, enriched }`，带 `universe=1` 时再加 `universe: { ok, requested, fetched, pages, deltaRanks, error?, deduped?, failedWindows? }`（同日重复触发返回上次保存的摘要并带 `deduped: true`；任一窗口预计算或写入失败时都不写刷新标记、允许同日重试，部分失败保持 `ok: true` 并附 `failedWindows`，三窗口全部失败时 `ok: false`）。`enriched = { attempted, succeeded, failed, skipped, budgetExhausted }` 是快照后元数据补全统计：单次最多尝试 10 个、并发 3、总预算 8 秒；`skipped` 含超限与预算耗尽未处理数量，`budgetExhausted` 区分是否因预算耗尽提前停止；单条失败只记日志、存在失败或预算耗尽时输出汇总日志，失败仓库不做持久负缓存、下一次快照仍会重试，补全失败/超时不影响快照成功语义。仅同源请求允许，跨站 `Origin` 返回 403；配置 `SNAPSHOT_TOKEN` 后缺少或错误令牌返回 401；生产运行时（`NEXTJS_ENV` 或 `NODE_ENV=production`，两者均未设置/空串/未知值也按生产处理；Host 严格解析后非本地）未配置令牌且未设 `ALLOW_INSECURE_SNAPSHOT=1` 时 fail-closed 返回 503 `{ error }`；两条上游全部失败返回 503 `{ ok:false, error, sources }`；按 window 隔离的进程内防重入（不同窗口互不阻塞）。 |
| GET | `/api/snapshot-dates` | 可用历史快照日期（降序，最多 90 个）。返回 `{ dates: string[] }`，空库返回空数组；读取失败返回 500 `{ error, requestId }`；前端据此决定是否显示历史入口。 |
| GET | `/api/health` | 健康检查。返回 `{ ok:true, checkedAt, db:{ repos, snapshots, ranks, cacheLive, cacheExpired, lastSnapshotDate, deltaRanks:{ latestDate, rows } }, warnings:[{ code, message }] }`；`deltaRanks` 反映追踪池预计算是否在正常产出（`latestDate` 落后说明每日刷新断了）；未配置 `SNAPSHOT_TOKEN` 时 `warnings` 带 `SNAPSHOT_TOKEN_MISSING`（只暴露配置状态，不泄漏令牌值）；数据库不可用返回 503 `{ ok:false, error, requestId }`。可直接接 Uptime 探针。 |

`GET /api/rankings` 在生产 Worker 上套了一层 30 秒边缘缓存（`caches.default`，响应头 `x-edge-cache: HIT|MISS`）。注意 Worker 直接返回的响应不会只凭 `Cache-Control` 进入 Cloudflare 站点缓存，必须显式写 Cache API；本地 Node 运行时该层自动跳过。`withEdgeCache` 默认等待 `cache.put` 完成后再返回，也支持交由 `ctx.waitUntil` 托管；写入失败只记录带 URL 的警告，不影响正常 200 响应。速率限制在边缘缓存之前执行：429 不进缓存、不读 D1/上游；计数为 per-isolate 最佳努力，进程内 IP 计数表上限 5000（满时先清理过期窗口，再按插入顺序淘汰最旧条目）。

进程内上游缓存有界（最多 256 条 LRU + TTL 过期淘汰），`http_cache` 会在写路径按小时节流自动清理过期超过 7 天的行（Cron `prune=1` 仍是每日兜底）；极端筛选组合下旧 key 被淘汰后回落到 `http_cache`，只影响命中率不影响正确性。

内部错误（500/503）统一返回脱敏后的 `{ error, requestId }`（健康检查 503 额外带 `ok: false`，`/api/snapshot` 上游全失败 503 仍带 `sources`），原始异常只写服务端日志并用 `requestId` 关联；默认不返回 `detail`，仅 `isProductionRuntime` 判定为非生产（显式 `development`/`test`）且显式 `EXPOSE_ERROR_DETAIL=1` 时附加。前端的错误提示无需依赖 `detail`。

示例：

```bash
curl 'http://localhost:3000/api/rankings?window=weekly&dimension=star-delta&limit=5'
curl 'http://localhost:3000/api/repos/vercel/next.js?window=monthly'
curl 'http://localhost:3000/api/history?fullName=vercel/next.js&days=30'
curl -X POST 'http://localhost:3000/api/snapshot' -H 'Content-Type: application/json' -d '{"window":"weekly"}'
curl 'http://localhost:3000/api/rankings?window=weekly&date=2026-12-10'
curl 'http://localhost:3000/api/snapshot-dates'
# 手动刷新每日追踪池（写入约 1000 仓快照并重算增量榜）
curl -X POST 'http://localhost:3000/api/snapshot?universe=1'
# 线上触发快照必须带令牌（与 Cron 使用同一个 secret）
curl -X POST 'https://<worker>.workers.dev/api/snapshot?window=weekly' -H "Authorization: Bearer $SNAPSHOT_TOKEN"
```

注意：线上（生产运行时且 Host 非本地：`NEXTJS_ENV`/`NODE_ENV=production`，或两者均未设置）漏配 `SNAPSHOT_TOKEN` 时 `/api/snapshot` 会 fail-closed 返回 503，而不是对外开放；上线后请检查 `GET /api/health` 的 `warnings` 是否为空。

## 定时快照

**线上**：`wrangler.jsonc` 里的 `triggers.crons` 每天 02:17 UTC 触发一次，`worker.ts` 的 `scheduled` 会串行请求内部 `/api/snapshot`（daily → weekly → monthly），无需额外服务。本地可用 `npx wrangler dev --test-scheduled` 后访问 `http://127.0.0.1:8787/cdn-cgi/handler/scheduled?cron=17+2+*+*+*` 触发。

> 本地预览注意：`npm run preview` / `wrangler dev` 会加载 `wrangler.jsonc` 的 `NEXTJS_ENV=production`，而内部 Cron 请求指向 `https://github-pulse.internal`（非本地 Host；Host 缺失同样视为非本地）。若未配置 `SNAPSHOT_TOKEN`，`/api/snapshot` 会按生产 fail-closed 返回 503。本地验证 Cron 前请在 `.dev.vars` 中配置 `SNAPSHOT_TOKEN`（`worker.ts` 会自动带上 `Authorization: Bearer`），或临时设置 `ALLOW_INSECURE_SNAPSHOT=1`。

**手动 / 本地**：`npm run snapshot` 是一个 HTTP 客户端，打的是运行中的服务（`npm run dev` 或线上部署），口径与接口完全一致：

```bash
npm run snapshot                        # 依次抓取 daily / weekly / monthly
npm run snapshot -- --window=weekly     # 只抓 weekly
npm run snapshot -- --window=daily,weekly
npm run snapshot -- --url=https://<worker>.workers.dev
PULSE_URL=http://localhost:4000 npm run snapshot   # 也可以用环境变量
```

单个窗口失败不中断其余窗口，但有失败时退出码为 1，便于监控。

## 部署到 Cloudflare

**不想用命令行？** 用控制台连接 GitHub 仓库即可自动构建部署，完整步骤（含 D1 创建、构建命令、密钥、Cron、排错对照表）见 [`docs/deploy-cloudflare-dashboard.md`](docs/deploy-cloudflare-dashboard.md)。

命令行方式：

```bash
npx wrangler login                       # 只需一次
npx wrangler d1 create github-pulse      # 记下返回的 database_id
# 把 database_id 填进 wrangler.jsonc 的 d1_databases[0].database_id
npx wrangler secret put GITHUB_TOKEN     # 强烈建议：共享出口 IP 下匿名配额极易打满
npx wrangler secret put SNAPSHOT_TOKEN   # 线上必填：Cron/手工触发快照鉴权
npm run deploy                           # opennextjs-cloudflare build + deploy
```

> 仓库里的 `wrangler.jsonc` 当前已绑定原维护者的专用 D1 `database_id`（不是占位符；本地 `npm run dev` 只用 miniflare 本地库）。在新账号/新环境部署时，必须先在**自己的** Cloudflare 账号下创建 D1，再把新的 `database_id` 替换进去；是否把仓库默认 id 改为占位符由 owner 最终定夺。

- 表结构会在首次请求时自动创建，无需跑迁移脚本。
- 生产变量走 `wrangler secret` / `wrangler.jsonc` 的 `vars`，本地 `.env` 不会上传。
- 进程内缓存与快照防重入是 per-isolate 的，跨实例靠 D1 的 `http_cache` 表，属于预期行为。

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
    cache/                # 内存 + D1 HTTP 缓存
    db/                   # 驱动抽象（D1 生产 / SQLite 仅单测）、建表与查询
    rankings/             # 数据组装、增量计算、聚合与排序
    cron/                 # Cron 窗口编排纯函数（worker.scheduled 委托）
    types.ts / utils.ts   # 共享类型与格式化工具
scripts/snapshot.ts       # 命令行快照入口（HTTP 调用 /api/snapshot）
worker.ts                 # Cloudflare Worker 自定义入口（fetch 透传 + Cron）
wrangler.jsonc            # Worker / D1 / Assets / Cron 配置
open-next.config.ts       # OpenNext 构建配置
openspec/                 # 需求规格与任务清单
.wrangler/state/          # 本地 D1 数据（自动创建，已 gitignore）
```

## 常见问题

**Q：页面能打开但图表是空的 / 提示数据不足？**
首次运行数据库没有历史快照，只能依赖 Trending 的官方增量；`all` 窗口则完全依赖 Search。先点「快照」或运行 `npm run snapshot`，连续积累 2 天以上后趋势曲线与精确增量才会出现。

**Q：遇到 GitHub API 限流（403 / 429）怎么办？**
未配置 Token 时配额很低（60 次/小时）。在 `.env` 中设置 `GITHUB_TOKEN` 后重启即可提升到 5000 次/小时。接口会把限流视为上游失败并降级为缓存 / 空数据，页面显示 stale 提示而不是崩溃。

**Q：Trending 页面解析失败会怎样？**
GitHub 偶尔会调整 Trending 的 HTML 结构。解析失败时该数据源被标记为不可用，接口降级使用 Search 结果与已有快照，不会返回 500；可查看服务端日志中的 `[trending]` 报错。

**Q：报错「未找到 D1 绑定 DB」？**
本地开发需要 `next.config.ts` 顶层的 `initOpenNextCloudflareForDev()`（已内置）以及合法的 `wrangler.jsonc`；线上需要在自己账号下 `wrangler d1 create` 后把本账号的真实 `database_id` 填进 `wrangler.jsonc`（仓库默认 id 是原维护者的专用库，换账号必须替换）。`better-sqlite3` 现在只在单测里用（devDependencies），与运行时无关。

**Q：端口 3000 被占用？**
`npm run dev -- -p 3939` 或 `npm run start -- -p 3939`。

**Q：接口返回 500/503 时如何排查？**
响应体只包含通用 `error` 与 `requestId`，按 `requestId` 搜索服务端日志中的 `[api/...] requestId=...` 即可拿到完整异常；本地调试可临时设置 `EXPOSE_ERROR_DETAIL=1`（且运行时为显式 `development`/`test`，`NEXTJS_ENV`/`NODE_ENV` 均非 `production`）让响应附带 `detail`。

**Q：数据会提交到 Git 吗？**
不会。`.wrangler/`（本地 D1）、`.open-next/`、`.env`、`.next` 均在 `.gitignore` 中。
