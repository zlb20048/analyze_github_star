# Proposal

## Why

只读评审发现三类 P1 安全与稳定性缺陷，会在生产部署下放大为可被滥用的写入入口、内存/数据库膨胀与 Workers 请求预算风险：

1. **生产环境未配置 `SNAPSHOT_TOKEN` 时 fail-open（P1-5）**：`isSnapshotAuthorized` 在 `SNAPSHOT_TOKEN` 为空时无条件返回 `ok + missing-config`。本地开发需要这个便利路径，但生产部署漏配 secret 后，任何知道地址的人都可以触发 `POST /api/snapshot` 消耗上游配额并写库；健康接口也没有任何配置告警。
2. **公共接口无限流、内存缓存与缓存键无上限（P1-6）**：`/api/rankings` 是公开 GET，没有按 IP 的速率限制；`src/lib/cache/index.ts` 的进程内 `Map` 没有条目上限与主动过期清理，查询条件不同就会不断产生新 key；`http_cache` 只在 Cron 带 `prune=1` 时清理，没有写路径的兜底维护；`language` / `topic` / `keyword` 只校验了 1–128 长度，没有字符集限制，也不与本地匹配语义对齐，超长或含控制字符的输入会进入向上游下推的 Search 查询。
3. **快照后串行补全最多 60 个外部请求（P1-7）**：`enrichMissingMetadata` 默认 `limit=60` 串行 `fetchRepoDetail`，Cron 一次触发 daily/weekly/monthly（再加 daily 追踪池 10 页 Search），单次触发最多叠加 180 个详情请求，存在 Workers 子请求数与执行时长风险；补全结果也只有一个 `{attempted, succeeded, failed}`，不区分「达到单次上限」与「时间预算耗尽而提前停止」。

## What Changes

- **快照鉴权生产 fail-closed**：`isSnapshotAuthorized` 在未配置 `SNAPSHOT_TOKEN` 时保留本地开发例外；当运行于生产（`NEXTJS_ENV === 'production'`）且请求 Host 非 `localhost`/`127.0.0.1`/`::1`（含 `*.localhost`）时拒绝，路由返回 **503** 并说明未配置令牌；显式 `ALLOW_INSECURE_SNAPSHOT=1` 可覆盖生产判定（仅用于受控环境）。`/api/health` 响应新增只读字段 `warnings`，未配置令牌时返回配置告警（不泄漏令牌值），不改变既有 `ok/checkedAt/db` 契约。
- **公开接口限流与缓存上限**：
  - `/api/rankings` 入口按客户端 IP 做固定窗口速率限制（120 次/分钟，`cf-connecting-ip` 优先、回退 `x-forwarded-for` 首个地址），超限返回 429 JSON 与 `Retry-After` 头；进程内计数是 per-isolate 的最佳努力限制，多实例部署下总量会按实例数放大，已在代码与文档明确说明。
  - 进程内缓存改为有界 LRU（最多 256 条），命中时刷新顺序，读取到过期条目时淘汰，写入时先清理过期条目再按最久未使用淘汰。`http_cache` 在写入路径增加按小时节流的自动过期清理（沿用 7 天保留期以保留 stale 兜底），Cron 的 `prune=1` 保持不变。
  - 筛选参数明确上限与字符集：`language`、`topic`、`keyword` 去除首尾空白后长度 MUST ≤ 64；`language` 只允许 Unicode 字母/数字与空格、`.`、`+`、`#`、`_`、`-`；`topic` 只允许 ASCII 字母/数字与 `-` 且以字母或数字开头；`keyword` 只允许 Unicode 字母/数字与空格、`.`、`_`、`+`、`#`、`@`、`/`、`-`。非法输入在 API 与 service 层均抛出/返回 400，不触发上游请求。
- **快照后元数据补全预算化**：默认单次补全上限从 60 降为 10，并发上限 3，总时间预算 8 秒；超出单次上限或预算耗尽的候选留待后续快照/详情按需补全。`EnrichmentResult` 扩展为 `{attempted, succeeded, failed, skipped, budgetExhausted}`，快照成功语义与补全失败/超时解耦；仍先写快照再补全，补全过程任何失败都不影响已写入结果。

## Capabilities

### New Capabilities

（无新增能力）

### Modified Capabilities

- `github-data/ingestion`：修改「缓存与请求节流」（内存 LRU 上限、TTL 淘汰、`http_cache` 写路径节流清理）、「快照写入鉴权」（生产未配置令牌 fail-closed 503、显式开发开关、健康接口告警）、「快照后元数据补全」（小批量 10、并发 3、时间预算 8 秒、结果字段区分预算耗尽）。
- `dashboard/rankings`：修改「筛选条件」（长度与字符集限制、400 语义），新增「公开榜单接口速率限制」requirement。

## Impact

- 代码：`src/lib/rankings/service.ts`、`src/lib/cache/index.ts`、`src/lib/db/index.ts`、`src/lib/rate-limit.ts`（新增）、`src/app/api/snapshot/route.ts`、`src/app/api/rankings/route.ts`、`src/app/api/health/route.ts`、`src/components/dashboard/types.ts`。
- API：`POST /api/snapshot` 在「生产 + 未配置 `SNAPSHOT_TOKEN`」时由放行改为 503；`GET /api/health` 新增 `warnings` 数组（向后兼容）；`GET /api/rankings` 新增 429 限流响应与筛选参数 400 边界；`enriched` 新增 `skipped` 与 `budgetExhausted` 字段（前端类型保持可选兼容）。
- 文档：`README.md`、`CLAUDE.md`、`docs/deploy-cloudflare-dashboard.md` 同步环境变量（`ALLOW_INSECURE_SNAPSHOT`）、fail-closed 语义、限流与补全预算说明。
- 测试：`src/lib/cache/index.test.ts`、`src/lib/db/index.test.ts`、`src/lib/rankings/service.test.ts`、`src/lib/rate-limit.test.ts`（新增）。
