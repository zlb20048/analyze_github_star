# 通过 Cloudflare 控制台（界面）部署本工程

本文只讲**不使用 wrangler 命令行**的部署方式：在 Cloudflare 控制台里连接 GitHub 仓库，由 Cloudflare 的构建服务（Workers Builds）自动跑 `opennextjs-cloudflare build` 并部署。

> 仓库：`zlb20048/analyze_github_star`，默认分支 `main`。下文所有"点哪里"都对应 2026 年当前控制台布局；若菜单改名，按括号里的英文关键词找。

## 这套工程部署后长什么样

| Cloudflare 资源 | 名字 | 从哪来 |
| --- | --- | --- |
| Worker | `github-pulse` | `wrangler.jsonc` 的 `name` |
| D1 数据库 | `github-pulse` | 仓库已绑定原维护者的专用库；**在你自己的账号部署时需先在控制台创建，再把新 ID 填回 `wrangler.jsonc`** |
| 静态资源 | `ASSETS`（Worker 的 Assets 绑定） | 构建产物 `.open-next/assets` |
| Cron 定时器 | 每天 `17 2 * * *`（UTC）| `wrangler.jsonc` 的 `triggers.crons` |

部署完成后：GitHub 仓库推送到 `main` → Cloudflare 自动构建 + 部署 → Worker 提供页面与 `/api/*`，Cron 每天自动跑一次快照写 D1。

---

## 步骤 1：创建 D1 数据库

控制台 → **Storage & Databases（存储和数据库）→ D1 SQL Database → Create（创建）**

- 名称填 `github-pulse`（名字随便，但要和 `wrangler.jsonc` 里的 `database_name` 一致，避免以后混淆）
- 创建后进入该数据库页面，复制 **Database ID**（一串 UUID，形如 `a1b2c3d4-....`）

> 这时不需要建表、不需要导入 SQL：表结构由代码在**第一次请求时自动创建**（`src/lib/db/driver.ts` 的 `SCHEMA_STATEMENTS` + `ensureSchema()`）。

## 步骤 2：把 Database ID 填进配置文件并推送

这是整个界面流程中**唯一需要改代码**的地方。仓库里当前的 `database_id` 已绑定原维护者的专用 D1（不是占位符）；在**你自己的** Cloudflare 账号部署时必须替换成步骤 1 创建的库 ID，否则绑定会指向不属于你的库并报错（是否把仓库默认 id 改为占位符待 owner 最终定夺）。打开 `wrangler.jsonc`：

```jsonc
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "github-pulse",
    "database_id": "<替换为你账号下步骤 1 复制的真实 ID>"  // ← 不要沿用仓库里原维护者的专用库 ID
  }
]
```

提交并推送到 GitHub：

```bash
git add wrangler.jsonc
git commit -m "配置 Cloudflare D1 数据库 ID"
git push
```

**为什么不能只在面板里加绑定**：每次部署时 wrangler 会按 `wrangler.jsonc` 重写 Worker 的绑定，id 缺失/不属于当前账号会导致绑定指向不存在的库（报 `D1_ERROR` 或直接部署失败）。配置文件才是唯一事实来源。

## 步骤 3：从 GitHub 创建 Worker

控制台 → **Workers & Pages（Workers 和 Pages）→ Create（创建）→ Workers → Import a repository / Connect to Git（导入仓库）**

- 首次使用需要授权 Cloudflare 访问你的 GitHub 账号，只授权 `analyze_github_star` 这一个仓库即可

在构建配置页填：

| 字段 | 值 | 说明 |
| --- | --- | --- |
| Repository | `zlb20048/analyze_github_star` | |
| Production branch | `main` | 只有这个分支的提交会部署到正式域名 |
| Root directory | `/`（留空） | 项目就在仓库根目录 |
| Build command | `npx opennextjs-cloudflare build` | **不要用 `npm run build`** |
| Deploy command | `npx opennextjs-cloudflare deploy` | 控制台默认值通常是 `npx wrangler deploy`，改成这个更稳（内含适配检查） |
| 环境变量 | `NODE_VERSION=22` | 可选但建议：Next 16 要求 Node ≥ 20，锁住版本免得以后默认值变了 |

**不要选 "Next.js" 框架预设**：Cloudflare 的 Next.js 预设走的是 Pages + `@cloudflare/next-on-pages`，只支持到 Next 15.5，本项目是 Next 16 + `@opennextjs/cloudflare`，用预设会在构建阶段就失败。

构建时 Cloudflare 会执行 `npm ci`（读取已提交的 `package-lock.json`）再执行上面的构建命令。`@opennextjs/cloudflare` 与 `wrangler` 都在 `devDependencies` 里，所以**不要**在构建环境里设置 `NODE_ENV=production`，否则它们不会被安装，构建报 "command not found"。

## 步骤 4：添加 GitHub Token 与快照令牌（强烈建议 / 线上必填）

Worker 页面 → **Settings（设置）→ Variables and Secrets（变量和密钥）→ Add（添加）**

| 名称 | 类型 | 值 |
| --- | --- | --- |
| `GITHUB_TOKEN` | **Secret**（加密） | 一个 GitHub Personal Access Token（无需任何 scope，公开数据只读即可） |
| `SNAPSHOT_TOKEN` | **Secret**（加密） | 自己生成的一串随机字符（例如 `openssl rand -hex 24`）。**线上必填**：生产运行时（`NEXTJS_ENV=production` 或 `NODE_ENV=production`，两者均未设置/空串/未知值也按生产处理）且 Host 严格解析后非本地地址未配置时，`/api/snapshot` 会 fail-closed 返回 503，`/api/health` 的 `warnings` 会提示 `SNAPSHOT_TOKEN_MISSING`；这也是 Cron 能继续跑快照的前提 |

`SNAPSHOT_TOKEN` 的作用：`/api/snapshot` 是唯一会抓上游并写库的入口，配置令牌后 Cron（`worker.ts`）会自动带上 `Authorization: Bearer`，手工触发则用：

```bash
curl -X POST "https://<你的域名>/api/snapshot?window=weekly" -H "Authorization: Bearer $SNAPSHOT_TOKEN"
```

注意：页面右上角的「快照」按钮在配置令牌后会收到 401 —— 浏览器不可能持有密钥，这是设计取舍；页面会自动禁用该按钮并提示「由每日定时任务自动更新」。

部署后建议 `curl https://<你的域名>/api/health` 确认 `warnings` 为空（未配置 `SNAPSHOT_TOKEN` 会看到 `SNAPSHOT_TOKEN_MISSING`）；若需在受控环境临时放行无令牌快照，可显式设置普通变量 `ALLOW_INSECURE_SNAPSHOT=1`，但不要在生产长期开启。

为什么要加 GITHUB_TOKEN：Cloudflare 的出口 IP 是大量用户共享的，匿名调用 GitHub API 的配额只有 60 次/小时，线上极可能被别人吃满，表现为页面频繁降级（`degraded` / 空榜单）。配上 token 后是 5000 次/小时。同一个令牌还决定每日追踪池的规模：配置后抓取前 10 页（1000 个仓库），未配置只抓前 3 页（300 个），覆盖不足时老仓库的暴涨更难进榜。

> 分工原则：**密钥只在面板里加**（加密存储、不会写进仓库）；非密钥变量（如 `NEXTJS_ENV`）写在 `wrangler.jsonc` 的 `vars` 里，因为面板里手动加的普通变量会在下次部署时被配置文件覆盖。

## 步骤 5：确认 Cron 触发器

Worker 页面 → **Triggers（触发器）→ Cron Triggers**，应能看到 `17 2 * * *`，它来自 `wrangler.jsonc` 的 `triggers.crons`，部署时自动生效。

它的作用是每天抓一次快照写进 D1（`worker.ts` 的 `scheduled` 依次跑 daily / weekly / monthly）。因此历史快照只支持今日 / 本周 / 本月三个窗口，不支持「全部时间（all）」。没有历史快照时页面只能用 Trending 的官方增量，`rankDelta`（名次涨跌）也永远是 `—`。

## 步骤 6：首次部署与验收

1. 步骤 3 点 **Deploy** 后会开始第一次构建（约 2–4 分钟）。构建日志里应依次看到 `Next.js build`、`OpenNext — Generating bundle`、`Worker saved in .open-next/worker.js`。
2. 打开 Worker 的 `https://github-pulse.<你的子域名>.workers.dev`。若子域名还没开通，在 **Settings → Domains & Routes → workers.dev** 处启用。
3. 首屏应是骨架屏 → 几秒后出现 KPI 与榜单（第一次请求要抓 Trending + Search，冷启动约 3–40 秒；之后命中 D1 缓存，通常 100ms 内）。
4. 用带令牌的请求手动触发一次采集，成功后 `snapshots` 表就有当天记录（配置 `SNAPSHOT_TOKEN` 后页面右上角的「快照」按钮会被禁用并返回 401，这是设计取舍）：

   ```bash
   curl -X POST 'https://github-pulse.<子域名>.workers.dev/api/snapshot?window=weekly' -H "Authorization: Bearer $SNAPSHOT_TOKEN"
   ```

   也可以直接验证榜单接口：

   ```bash
   curl 'https://github-pulse.<子域名>.workers.dev/api/rankings?window=weekly&limit=3'
   ```

   返回 200 且 `degraded: false` 即表示两条上游都通；`GET /api/health` 返回 200 且 `warnings` 为空表示 `SNAPSHOT_TOKEN` 已正确配置。

## 以后怎么更新

推送到 `main` → Cloudflare 自动重建部署。非 `main` 分支的提交会部署成预览环境（独立 URL，同一个 Worker 的预览副本），**但这些预览环境绑定的是同一个 D1 数据库**，会写同一份数据——调试写库逻辑时注意别把正式数据弄脏（必要时另建一个 D1 并在预览环境单独配置）。

## 常见问题对照

| 现象 | 原因与处理 |
| --- | --- |
| 构建报 `command not found: opennextjs-cloudflare` | 构建环境设置了 `NODE_ENV=production`，devDependencies 被跳过。删掉该变量 |
| 构建报 `Could not resolve "./.open-next/worker.js"` | Build command 没跑，或写成了 `npm run build`。必须是 `npx opennextjs-cloudflare build` |
| 部署后接口 500，日志有 `未找到 D1 绑定 DB` | `wrangler.jsonc` 的 `database_id` 仍指向原维护者的专用库/不属于当前账号（需换成自己创建的 D1 ID），或 `binding` 被改成别的名字（代码里固定读 `env.DB`） |
| 部署后接口 500，日志有 `D1_ERROR` / `no such table` | 极少数情况下首次请求自举失败（例如一次性并发建表）；再刷新一次即可。仍失败则查日志里的 SQL 报错 |
| 手动 `POST /api/snapshot` 返回 401 | 已配置 `SNAPSHOT_TOKEN` 但请求没带令牌；用 `Authorization: Bearer $SNAPSHOT_TOKEN` 重试 |
| `POST /api/snapshot` 返回 503 且提示「未配置 SNAPSHOT_TOKEN」 | 生产环境 fail-closed：执行 `wrangler secret put SNAPSHOT_TOKEN`（或控制台添加 Secret）后重新部署；`/api/health` 的 `warnings` 也会提示 |
| Cron 日志出现 503 / 401 | 先核对 `SNAPSHOT_TOKEN` 是否已配置且与手工触发一致；生产漏配会返回 503 |
| 本地 `npm run preview` / `wrangler dev --test-scheduled` 触发 Cron 返回 503 | 本地预览同样加载 `wrangler.jsonc` 的 `NEXTJS_ENV=production`，内部 Cron 请求指向 `https://github-pulse.internal`（非本地 Host；Host 缺失同样视为非本地），未配置 `SNAPSHOT_TOKEN` 时按生产 fail-closed 拒绝。在 `.dev.vars` 配置 `SNAPSHOT_TOKEN`（`worker.ts` 会自动带 Bearer 头），或临时设置 `ALLOW_INSECURE_SNAPSHOT=1` |
| 接口 500/503 只返回通用 `error` 与 `requestId` | 生产默认不回显内部 `detail`（`NEXTJS_ENV=production`、`NODE_ENV` 缺失/空串/未知值都按生产处理）；用 `requestId` 在 Worker Logs 中搜索 `[api/...] requestId=...` 查原始异常。本地排查可设 `EXPOSE_ERROR_DETAIL=1`（且显式 development/test 非生产环境） |
| `GET /api/rankings` 或 `/api/repos` 返回 429 | 客户端 IP 触发该路由的限流（各 120 次/60 秒/实例，`rankings` 与 `repos` 使用独立计数桶），按 `Retry-After` 等待；进程内计数是多实例近似值 |
| 页面能用但一直降级、`degraded: true` | 没配 `GITHUB_TOKEN`，共享出口 IP 把匿名配额用完了；或 GitHub 侧限流（403/429） |
| `stale: true` 一直出现 | 上游长时间不可用，接口在用过期缓存兜底；先确认 token 与网络 |
| Cron 到点没跑 | Triggers 页面看有没有 `17 2 * * *`；Cron 日志在 Worker → Logs（需开启 observability，`wrangler.jsonc` 已开启） |
| 页面一直停在骨架屏（**仅本地开发会遇到**） | 那是 dev server 的跨站来源限制，见 `CLAUDE.md` 的「开发环境陷阱」；线上部署不受影响 |
