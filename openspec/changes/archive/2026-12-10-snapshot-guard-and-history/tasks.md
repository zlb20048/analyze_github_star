# Tasks

## 1. 写入接口鉴权

- [x] 1.1 在 `src/lib/rankings/service.ts` 增加 `isSnapshotAuthorized(headers): { ok: boolean; reason: 'missing-config' | 'missing-token' | 'invalid-token' | 'ok' }`，读取 `process.env.SNAPSHOT_TOKEN`，支持 `Authorization: Bearer` 与 `x-snapshot-token`，使用常量时间比较，密钥不出现在返回值与日志中
- [x] 1.2 `/api/snapshot` 路由在跨站校验之后调用鉴权：未配置密钥 → 放行并打印一次警告；配置了但请求不匹配 → 401 `{ error: '未授权：缺少或错误的快照令牌' }`，且不触发任何采集
- [x] 1.3 `worker.ts` 的 `scheduled()` 在内部请求上带 `Authorization: Bearer ${env.SNAPSHOT_TOKEN}`（未配置时不带）；`scripts/snapshot.ts` 读取 `SNAPSHOT_TOKEN` 环境变量并带同样的头
- [x] 1.4 单元测试：正确令牌通过、缺失/错误令牌 401 且零写入、未配置时放行、跨站 + 正确令牌仍 403、两种头部形式都生效
- [x] 1.5 补充 `.env.example`、README、`docs/deploy-cloudflare-dashboard.md`：`openssl rand -hex 32` 生成密钥，`wrangler secret put SNAPSHOT_TOKEN`，以及「配置后外部脚本必须带令牌」的说明

## 2. 快照后元数据补全

- [x] 2.1 在 `src/lib/rankings/service.ts` 增加 `enrichMissingMetadata(records, limit = 60)`：筛出缺少 `createdAt` 或 `pushedAt` 的仓库，按顺序调用 `fetchRepoDetail`（复用既有并发与超时保护），成功后回写 `repos`，返回 `{ attempted, succeeded, failed }`
- [x] 2.2 在 `fetchAndPersistSnapshot` 写入完成之后调用补全；失败只 `console.error`，不影响 `SnapshotResult` 的成功语义；`SnapshotResult` 增加 `enriched` 字段
- [x] 2.3 单元测试：缺字段仓库被补全并回写、记录完整不请求上游、超出上限只处理前 N 条、补全抛错时快照结果仍为成功
- [x] 2.4 验证真实链路：本地触发一次快照，确认 `repos` 表中此前缺 `createdAt` 的仓库被补全，且 `/api/rankings` 的年龄散点图排除数量下降

## 3. 历史榜单查询

- [x] 3.1 `src/lib/db/index.ts` 增加 `getRanksForDate(window: string, date: string): Promise<Array<{ fullName, rank, stars, forks, issues }>>`（`ranks JOIN snapshots`）与 `getRanksDates(limitDays = 90): Promise<string[]>`（降序、只取有 ranks 的日期）
- [x] 3.2 `src/lib/rankings/service.ts` 增加 `getHistoricalDashboardData({ date, window, dimension, filters, limit })`：查询当日名次与快照值、补齐 `repos` 元数据、复用 `buildRanking`（`previousRanks=null`、`delta` 全 null）、返回 `historical: true` 与 `snapshotDate`；无数据抛 `SnapshotDateNotFoundError`
- [x] 3.3 `/api/rankings` 接受可选 `date`：格式校验（`YYYY-MM-DD`、不晚于今天）→ 400；走历史分支 → `getHistoricalDashboardData`；无快照 → 404；未传 `date` 行为不变；历史响应使用 300 秒边缘缓存
- [x] 3.4 新增 `GET /api/snapshot-dates` → `{ dates: string[] }`
- [x] 3.5 `src/lib/types.ts` 增加 `DashboardData.historical: boolean` 与 `snapshotDate: string | null`；实时响应填充 `false` / `null`
- [x] 3.6 单元测试：历史查询返回当日名次且 `delta` 全为 null、聚合口径、日期格式/未来日期 400、无快照 404、日期列表降序与空库返回空数组

## 4. 历史快照界面

- [x] 4.1 工具栏增加日期选择（`<select>` 或原生 `input[type=date]` 受限选择），数据来自 `/api/snapshot-dates`；列表为空时不渲染入口
- [x] 4.2 `DashboardView` 的 URL 状态机加入 `date` 参数：写入、读取、与 `window/dimension/筛选` 组合请求；切回实时时移除参数
- [x] 4.3 历史视图渲染「历史快照 · <日期>」标识与「返回实时」按钮；禁用「快照」按钮与自动刷新；增量列显示 `—`
- [x] 4.4 图表区在历史视图显示「历史快照不含增量数据」说明；KPI 的增量卡片显示 `—` 而不是 0
- [x] 4.5 数据时效提示接入 `coverageDays`：当覆盖天数 < 当前窗口所需天数时显示「快照覆盖 N 天，该窗口精确增量需 M 天」；覆盖充足时不显示
- [x] 4.6 e2e：切换历史日期后出现历史标识且 URL 带 `date`；点击「返回实时」恢复；无日期时入口不显示

## 5. 回归与交付

- [x] 5.1 `npx tsc --noEmit -p .`、`npx vitest run`、`npx playwright test` 全部通过
- [x] 5.2 本地 `next dev` 真实验证：带/不带令牌触发快照、历史查询、日期列表、覆盖率提示
- [x] 5.3 隔离构建 + `wrangler dev` 验证 Cron 仍能写入（带 Secret），且未配置密钥时告警出现
- [x] 5.4 更新 `CLAUDE.md`（新增环境变量、历史查询契约、快照鉴权踩坑）与 `README.md`
- [x] 5.5 提交并把 openspec 变更归档（`openspec archive snapshot-guard-and-history --yes`）
