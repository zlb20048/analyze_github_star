# Design

## Context

- `worker.ts` 的 Cron 只触发 `daily`/`weekly`/`monthly`；`scripts/snapshot.ts` 默认窗口同样不含 `all`。`ranks` 表按 `(date, window)` 存储，因此永远不会有 `window=all` 的历史名次。
- `getHistoricalDashboardData` 目前只调用 `normaliseWindow` 后直接读 `getRankedSnapshotForDate(window, date)`；`window=all` 时查不到行，抛 `SnapshotDateNotFoundError`，路由映射 404「该日期没有快照」。
- 实时 `getDashboardData` 支持 `all`：不请求 Trending，按当前 star 降序，`deltaSource` 恒为 `insufficient`。
- 前端 `DashboardView` 用 URL `window`/`date` 驱动请求；历史模式目前已在工具栏禁用快照按钮、关闭名次变化列等，但窗口分段控件中的「全部」仍可点击。

## Goals / Non-Goals

**Goals:**

- 服务层用独立错误类型区分「历史核不支持 all」与「该日期没有快照」，并保证前者优先（400 而不是 404）。
- API 返回 400 与清晰中文提示，沿用现有 `{ error, validWindows, validDimensions }` 结构，`validWindows` 对历史 all 错误只列可用的三个窗口。
- UI 在历史模式下禁用「全部」选项，并给深链 `?date=...&window=all` 一个确定、可解释的回退（默认 weekly），不渲染空快照、不进入错误态。
- 实时 `window=all` 完全不受影响。

**Non-Goals:**

- 不为历史快照新增/回填 `window=all` 数据（Cron 与追踪池都不采集 all，且历史 all 的口径与实时 total star 不同）。
- 不改变实时 `all` 与新星仓库的既有联动纠正逻辑。
- 不引入新的 UI 组件库或全局状态。

## Decisions

### 1. 服务层专用错误与校验顺序

在 `service.ts` 新增：

```ts
export class HistoricalAllWindowUnsupportedError extends Error {
  constructor() {
    super('历史快照不支持「全部时间（all）」窗口，请选择 daily、weekly 或 monthly');
    this.name = 'HistoricalAllWindowUnsupportedError';
  }
}
```

`getHistoricalDashboardData` 在参数规范化（window/dimension/limit/date/filters）之后、调用 `getRankedSnapshotForDate` 之前判断 `window === 'all'` 并抛出该错误。放在读库之前保证「历史 all」优先于「该日期无快照」的 404：即使数据库里完全没有这一天的快照，也应告诉调用方窗口不支持而不是日期无快照。选专用错误类型而不是复用 `InvalidQueryError`，是为了让路由/测试能精确区分该语义，避免错误文案变化导致误判。

`utils.ts` 导出 `HISTORICAL_WINDOWS = ['daily','weekly','monthly']`，route 在历史 all 错误响应里将其作为 `validWindows`（不包含 `all`），避免把不可用值列给调用方。

### 2. API 映射 400

`route.ts` 在 catch 中先判断 `HistoricalAllWindowUnsupportedError`，用 `badRequest(error.message, HISTORICAL_WINDOWS)` 返回 400。`badRequest` 扩展可选 `validWindows` 参数（默认仍为 `TIME_WINDOWS`），响应结构保持 `{ error, validWindows, validDimensions }` 不变。该错误在 `SnapshotDateNotFoundError` 之前匹配；服务层抛出错误类型互不继承，因此顺序只影响可读性。

### 3. UI：历史模式禁用 all + 深链自动回退 weekly

新增纯函数模块 `src/components/dashboard/historical-window.ts`（参考 `rank-column.ts` 的可测拆分）：

- `isWindowSupportedForHistorical(window)`：`window !== 'all'`。
- `resolveWindowForView({ requestedWindow, isHistorical })`：实时视图原样返回；历史视图请求 `all` 时返回 `weekly` 并标记 `correctedFromHistoricalAll=true`；其他窗口原样返回。抽成纯函数便于单测覆盖深链解析。
- `isHistoricalAllUnsupportedError(status, message)`：识别 API 400 + 历史 all 文案，作为网络层兜底。

`DashboardView` 在解析 URL 后立即用 `resolveWindowForView` 得到实际 `timeWindow`，因此 `queryKey`、语言目录请求、组件渲染都使用纠正后的 `weekly`，绝不会向 API 发送 `date + window=all`。当发现原始状态为 `date=...&window=all` 时：

1. 用 toast 提示「历史快照不支持「全部时间」，已切换到「本周」视图」；
2. `updateParams({ window: undefined })` 清理 URL 中不受支持的 `window=all`（weekly 是默认窗口，直接移除更干净），避免刷新后重复纠正；
3. 用 ref 去重（仅当再次出现纠正时提示），避免同一状态多次弹 toast。

取舍：选择「自动回退到 weekly 并提示」而不是「停留在不支持页面引导切换」，原因是历史日期本身就是用户明确想看的，`weekly` 是默认历史窗口且一定有数据（只要该日有快照），体验连续；同时工具栏禁用「全部」可防止用户在历史模式下再次选中。若因旧服务端/异常路径仍收到历史 all 400，请求 catch 中复用同一提示与参数清理，不进入 `status='error'`，页面不会崩溃或停在错误态。

`handleWindowChange` 在历史模式下收到 `all`（例如键盘/程序化触发）时只提示、不写 URL。

`Toolbar` 利用已有的 `historicalDate` prop：当其为非空时，为「全部」按钮加 `disabled`、`aria-disabled` 与 `title="历史快照不支持「全部时间」窗口"`，并加禁用态样式。选择禁用而不是隐藏，是为了保持窗口控件的四个选项布局稳定，同时 hover/title 能解释为什么不能点。

## Risks / Trade-offs

- 深链回退到 weekly 并改写 URL 后，浏览器历史里不会保留原始 all 链接（使用 `router.replace`），与现有筛选同步语义一致；用户若需要分享历史链接会得到干净的 `?date=...`。
- 历史 all 错误优先于非法 date/filter：目前实现放在参数规范化之后，因此非法日期/筛选仍会先报各自的 400；两者同为 400，不影响契约。
- e2e 依赖本地已有快照日期，沿用现有「无快照则 skip」模式；如环境无法启动 Playwright，将在交付说明中注明。
