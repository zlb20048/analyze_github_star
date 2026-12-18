# Tasks

## 1. 服务层与 API

- [x] 1.1 `src/lib/utils.ts` 新增 `HISTORICAL_WINDOWS = ['daily','weekly','monthly']`
- [x] 1.2 `src/lib/rankings/service.ts` 新增 `HistoricalAllWindowUnsupportedError`；`getHistoricalDashboardData` 在读取快照前对 `window=all` 抛出该错误（优先于 404），实时 `getDashboardData` 不变
- [x] 1.3 `src/app/api/rankings/route.ts` 将 `HistoricalAllWindowUnsupportedError` 映射为 400，响应 `{ error, validWindows: HISTORICAL_WINDOWS, validDimensions }`

## 2. 前端历史模式与深链

- [x] 2.1 新增 `src/components/dashboard/historical-window.ts`：`isWindowSupportedForHistorical`、`resolveWindowForView`、`isHistoricalAllUnsupportedError`
- [x] 2.2 `src/components/dashboard/Toolbar.tsx`：历史模式下禁用「全部」窗口按钮并附提示
- [x] 2.3 `src/components/dashboard/DashboardView.tsx`：解析 URL 后用 `resolveWindowForView` 得到实际请求窗口；`date+window=all` 深链自动回退 weekly、提示并清理 URL；请求 catch 对历史 all 400 同样回退提示；`handleWindowChange` 历史模式拒绝 all

## 3. 测试

- [x] 3.1 `service.test.ts`：历史 date+all 抛 `HistoricalAllWindowUnsupportedError` 且不读快照表（优先于 404）；实时 `window=all` 回归
- [x] 3.2 `src/app/api/rankings/route.test.ts`：历史 all 错误映射 400 与文案/validWindows；实时 `?window=all` 返回 200 回归
- [x] 3.3 新增 `src/components/dashboard/historical-window.test.ts`：实时 all 不变、历史 all 回退 weekly、支持窗口判定、400 错误识别
- [x] 3.4 视环境补充 `e2e/dashboard.spec.ts` 历史深链 `date+window=all` 用例（无可测快照环境时沿用 skip）

## 4. 文档、规格与验证

- [x] 4.1 更新 `README.md`、`CLAUDE.md` 的历史 all 说明
- [x] 4.2 运行 `vitest run`、`npx tsc --noEmit -p .`、`openspec validate --all --strict`、`git diff --check`
- [x] 4.3 归档 change 到 `openspec/changes/archive/`，delta 并入 `openspec/specs/` 并再次 validate


## 新增测试摘要

合计新增 15 例（基线 246 → 261，测试文件 16 → 18）：实现阶段 11 例 + 评审后单元测试补充阶段 4 例（`Toolbar.test.ts` 3 例、`historical-window.test.ts` 1 例；`route.test.ts` 强化边缘缓存断言）。

- `src/lib/rankings/service.test.ts`（新增 2 例）：历史 `date+window=all` 抛 `HistoricalAllWindowUnsupportedError`、优先于无快照判断（快照表返回空仍抛专用错误）且不读取快照表；实时 `window=all` 回归返回累计 star 榜单。
- `src/app/api/rankings/route.test.ts`（新增 3 例 + 单测补充阶段强化缓存断言）：历史 all 专用错误映射 400 + 中文文案 + `validWindows=['daily','weekly','monthly']` 且不写边缘缓存（`store.size=0`、`putCalls=0`）；历史 all 不落 404（无 date 字段）且不写缓存；实时 `?window=all` 返回 200 且只调用 `getDashboardData`。
- `src/components/dashboard/historical-window.test.ts`（新增 7 例，含单测补充 1 例）：支持窗口判定（all 不支持）；实时 all 原样保留；历史受支持窗口原样保留；历史 all 回退 weekly 并标记纠正；识别 400 + 历史 all 文案；404/其他 400/5xx 不误判；仅命中任一关键词或状态缺失时不识别，避免误吞普通错误。
- `src/components/dashboard/Toolbar.test.ts`（新增，单测补充 3 例）：历史模式禁用「全部」并带 `disabled`/`aria-disabled`/原因 `title`，其余三个窗口可用且当前窗口 `aria-pressed=true`；实时模式不禁用「全部」；历史模式其他窗口不误伤当前窗口按钮。
- `e2e/dashboard.spec.ts`（新增 1 条，共 10 条）：历史深链 `?window=all&date=...` 自动回退本周、清理 URL 中 `window=all`、正常展示历史快照且「全部」按钮禁用、「本周」为生效窗口。

## 验证结果

- `PATH="$HOME/.local/opt/node24/bin:$PATH" npx vitest run`：18 files passed，261 tests passed（基线 246 + 新增 15，其中单测补充阶段 +4）
- 说明：文档收尾首次全量运行时，既有 P1-7 用例「单请求超出剩余预算时计入 failed」因真实 20ms 预算在并行负载下抖动失败 1 次；单文件运行及全量重跑均通过（261/261），非本变更引入。
- `PATH="$HOME/.local/opt/node24/bin:$PATH" npx tsc --noEmit -p .`：通过
- `PATH="$HOME/.local/opt/node24/bin:$PATH" npx playwright test`：10 passed（开发交付报告，含新增历史 all 深链用例，系统 Chrome + 本地 D1）
- `openspec validate --all --strict`：归档后 4 passed，0 failed
- `git diff --check`：clean
