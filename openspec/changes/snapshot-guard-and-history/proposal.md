# Proposal

## Why

仪表盘上线后暴露三个具体问题：

1. **写入接口没有身份校验**：`POST /api/snapshot` 只做同源检查，而「没有 Origin」的请求天然放行。线上实测不带任何凭证的 `curl -X POST` 直接返回 200——任何人都能反复触发采集，每次消耗 3 次 GitHub 请求与一次 D1 写入，被脚本刷就是配额与账单。
2. **图表被占位数据拖累**：Trending 页面不提供 `createdAt`/`pushedAt`/`topics`/`license`，入库时留空。线上 weekly 榜前 50 条里有 18 条缺 `createdAt`，导致年龄散点图必须声明「排除 18 个」、语言与主题聚合长期残缺。补全逻辑已经存在（`needsDetailEnrichment`），但只在用户点开详情抽屉时才触发——没人点的仓库永远补不上。
3. **已经写了历史却没有入口**：`ranks` 表按 `(date, window, full_name)` 保存了每日名次，`getRanksAt()` 也现成，但接口与界面只提供「此刻」的榜单。用户无法回答「上周这个时候榜上是谁」，这个机会几乎是白捡的。

## What Changes

- **写入接口鉴权**：`POST /api/snapshot` 在保留同源校验的基础上，要求携带与服务端共享的 `SNAPSHOT_TOKEN`（`Authorization: Bearer <token>` 或 `x-snapshot-token` 头）。环境变量未配置时（本地开发）保持现有行为，仅记录警告；线上未配置则拒绝所有非 Cron 调用。Cron 通过 Worker Secret 带上令牌。
- **快照时批量补全元数据**：每日快照结束后，对本次写入且缺少 `createdAt`/`pushedAt` 的仓库按语言/批次补一次 REST 详情（有并发与总量上限），把 `createdAt`/`pushedAt`/`license`/`topics` 回写。补全失败只记录，不影响快照成功语义。
- **历史榜单查询**：`GET /api/rankings` 新增可选 `date=YYYY-MM-DD`，返回该日期（UTC）已落库的榜单与当日 star 数；未指定日期时行为不变。历史视图不含「增量」语义——`delta` 一律为 `null`、`deltaSource=insufficient`，并回显 `snapshotDate`。
- **界面入口**：工具栏增加历史日期选择（仅在存在快照的日期范围内可选），选中后榜单与 KPI 切换到该日快照口径，并显示「历史快照 · 2026-12-09」标识与返回实时的按钮。
- **图表数据质量提示**：把已有的 `coverageDays` 用起来——在增量口径提示条里说明「快照覆盖 3 天，weekly 精确增量需 7 天」。

**BREAKING**：`POST /api/snapshot` 在配置了 `SNAPSHOT_TOKEN` 的环境中，不带令牌的请求由 200 变为 401。仓库自带的 `scripts/snapshot.ts` 与 `worker.ts` 同步改造，不影响正常使用；外部脚本需要补一个头。

## Capabilities

### New Capabilities

（无新增能力，本变更都在既有能力边界内）

### Modified Capabilities

- `github-data/ingestion`：新增「快照写入鉴权」与「快照后元数据补全」两条 requirement；`持久化每日快照` 补充「补全失败不阻断」的语义。
- `dashboard/rankings`：新增「历史日期查询」requirement，说明历史口径与实时口径的差异（无增量、回显 `snapshotDate`、不可组合 star-delta 排序语义）。
- `dashboard/experience`：新增「历史快照视图」requirement（日期选择、历史标识、返回实时），并在「数据时效提示」中补充口径覆盖率说明。

## Impact

- 代码：`src/app/api/snapshot/route.ts`、`src/app/api/rankings/route.ts`、`src/lib/rankings/service.ts`、`src/lib/db/index.ts`、`src/lib/github/search.ts`、`worker.ts`、`scripts/snapshot.ts`、`src/components/dashboard/{Toolbar,DashboardView,FilterBar,ChartsGrid}.tsx`、`src/lib/types.ts`。
- 配置：新增 `SNAPSHOT_TOKEN` 环境变量（`.env.example`、README、`docs/deploy-cloudflare-dashboard.md`、`wrangler.jsonc` 说明）。
- 数据：`repos` 表将被更快补全；`ranks` 表已有数据直接复用，无需迁移。
- 配额：每日 Cron 额外增加约 60 次 REST 详情请求（三个窗口去重后更少），相对 5000/h 配额可忽略。
