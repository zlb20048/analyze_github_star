# Proposal

## Why

历史快照视图选择「全部时间（all）」时目前没有明确语义：

1. **没有历史 all 快照**：Cron（`worker.ts`）与 `scripts/snapshot.ts` 只采集 `daily`/`weekly`/`monthly`，`ranks` 表不存在 `window=all` 的记录。
2. **表现为误导性 404**：`getHistoricalDashboardData` 直接查询 `ranks`，查不到就抛 `SnapshotDateNotFoundError`，API 返回 404「该日期没有快照」，用户无法区分「这一天没有快照」与「历史视图根本不支持全部时间」。
3. **UI 未禁用**：工具栏在历史模式下仍可点击「全部」，深链 `?date=...&window=all` 也会直接请求并落到 404 自动退回实时，状态来回跳变且没有解释。

Owner 决定：历史视图不支持 `all` 窗口；UI 在历史模式下禁用该选项并妥善处理深链，服务层返回明确可读的专用错误、API 映射为 400，实时 `window=all` 行为保持不变。

## What Changes

- **服务层**：新增 `HistoricalAllWindowUnsupportedError`；`getHistoricalDashboardData` 在 `window=all` 时抛出该错误，且校验先于「读取该日快照/判断 404」，保证历史 all 返回 400 而不是 404。实时 `getDashboardData({ window: 'all' })` 保持原样（累计 Star 按当前 star 降序）。
- **API**：`GET /api/rankings?date=...&window=all` 将该专用错误映射为 **400**，响应体沿用 `{ error, validWindows, validDimensions }` 结构，`validWindows` 只列出历史可用的 `daily/weekly/monthly`，错误文案明确说明历史快照不支持「全部时间」。
- **UI**：历史模式下工具栏禁用「全部」窗口按钮并附提示；新增纯函数 `historical-window.ts` 处理深链：`date=...&window=all` 自动解析为 `weekly` 作为实际请求窗口、提示用户并清理 URL 中的 `window=all`，不展示误导性空快照；若仍收到历史 all 的 400 响应也按同样方式回退提示而不是进入错误态。`?date=...&window=all` 之外，实时 `?window=all` 行为不变（含与新星仓库的联动纠正）。
- **文档**：同步 `README.md`、`CLAUDE.md` 的历史 all 说明。

## Capabilities

### New Capabilities

（无新增能力）

### Modified Capabilities

- `dashboard/rankings`：修改「历史日期查询」requirement，明确历史视图不支持 `all`、400 语义与优先级，以及实时 `all` 不受影响。
- `dashboard/experience`：修改「历史快照视图」requirement，明确历史模式下禁用「全部」选项与深链回退提示，避免误导性空快照或错误态。

## Impact

- 代码：`src/lib/rankings/service.ts`、`src/app/api/rankings/route.ts`、`src/lib/utils.ts`、`src/components/dashboard/Toolbar.tsx`、`src/components/dashboard/DashboardView.tsx`、`src/components/dashboard/historical-window.ts`（新增）。
- API：`GET /api/rankings?date=...&window=all` 由 404 改为 400 + 清晰中文错误信息；其余接口与实时查询不变。
- 测试：`service.test.ts`、`route.test.ts`、`historical-window.test.ts`（新增），必要时补 `e2e/dashboard.spec.ts` 历史深链用例。
