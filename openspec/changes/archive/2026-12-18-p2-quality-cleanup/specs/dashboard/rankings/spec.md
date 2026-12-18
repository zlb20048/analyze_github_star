# dashboard/rankings 增量规格：P2 质量收口

## MODIFIED Requirements

### Requirement: 榜单维度

系统 SHALL 支持以下排行维度：`star-delta`（窗口内 star 增量）、`new-repos`（窗口内新建仓库按当前 star 排序）、`language`（按主语言聚合的增量、仓库数与总 star）、`topic`（按 topic 聚合）、`owner`（按组织/作者聚合）。

#### Scenario: star 增量榜

- **WHEN** 请求维度为 `star-delta`
- **THEN** 返回按窗口增量降序排列的仓库列表，每条包含 `fullName`、`owner`、`language`、`delta`、`stars`、`deltaSource`

#### Scenario: 语言聚合榜

- **WHEN** 请求维度为 `language`
- **THEN** 返回每种语言的累计增量 `delta`、仓库数 `count` 与总 star `stars`（无 `null` 语言归入「其他」），并按总增量降序排列，总增量并列时按仓库数降序

#### Scenario: 新建仓库榜

- **WHEN** 请求维度为 `new-repos` 且窗口为 `monthly`
- **THEN** 只包含 `createdAt` 在 30 天内的仓库，并按当前 star 数降序排列

## ADDED Requirements

### Requirement: 仓库详情接口路径校验与速率限制

`GET /api/repos/[...slug]` 的路径 MUST 恰好为 `owner/name` 两段。`owner` MUST 符合 GitHub 用户名规则（≤39、仅字母数字与连字符、首尾非连字符）；`name` MUST ≤100 且匹配 `[A-Za-z0-9_.-]+`，但 MUST 拒绝 `.`/`..` 点段；非法路径返回 400 且 MUST NOT 读库或触上游。上游 URL 的 owner/name MUST 分别 `encodeURIComponent`。接口 MUST 在业务逻辑前复用 120 次/60 秒 IP 限流（独立 `repos` 计数桶，429 + `Retry-After`）。`/api/history` 的 `fullName` MUST 复用同一校验。

#### Scenario: 非法路径段被拒绝

- **WHEN** 请求 `/api/repos/../etc/passwd`、`/api/repos/owner/.`、`/api/repos/owner/..`、`/api/repos/-owner/repo`、`/api/repos/owner_/repo` 或超过长度上限的仓库名
- **THEN** 系统返回 400 与可读错误信息，且不读取 repos 表、不请求 GitHub 上游

#### Scenario: 点开头仓库名被接受

- **WHEN** 请求 `/api/repos/github/.github` 或 `/api/history?fullName=github/.github`
- **THEN** 路径通过校验并进入正常查询流程，而不是返回 400

#### Scenario: 上游 URL 分段编码

- **WHEN** 构造 `GET /repos/{owner}/{name}` 上游请求
- **THEN** owner 与 name 分别经过 `encodeURIComponent` 后再拼接，不允许原始字符串直接进入路径

#### Scenario: 仓库详情限流

- **WHEN** 同一 IP 在 60 秒窗口内第 121 次请求 `/api/repos/owner/name`
- **THEN** 系统返回 429 与正整数 `Retry-After`，且本次请求不读取数据库、不触上游、不进入业务处理

#### Scenario: 不同路由计数桶隔离

- **WHEN** 同一 IP 已耗尽 `/api/rankings` 的 120 次额度
- **THEN** 该 IP 访问 `/api/repos` 仍可正常放行，不受榜单接口计数影响
