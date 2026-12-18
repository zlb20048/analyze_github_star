# dashboard/rankings 增量规格：参数边界与公开接口限流

## MODIFIED Requirements

### Requirement: 筛选条件

榜单查询 SHALL 支持 `language`、`topic`、`keyword` 三个可选筛选条件，多个条件之间为 AND 关系。`keyword` MUST 对仓库全名与描述做不区分大小写的包含匹配。三个筛选参数在去除首尾空白后长度 MUST 不超过 64 个字符，且 MUST 满足各自字符集：`language` 只允许 Unicode 字母/数字与空格、`.`、`+`、`#`、`_`、`-`；`topic` 只允许 ASCII 字母/数字与 `-` 且首字符不能为 `-`；`keyword` 只允许 Unicode 字母/数字与空格、`.`、`_`、`+`、`#`、`@`、`/`、`-`。任一参数超长或包含不允许的字符时，系统 MUST 返回 400（service 层抛出参数校验错误），且 MUST NOT 发起任何上游请求或读取快照数据。

#### Scenario: 组合筛选

- **WHEN** 请求同时包含 `language=Rust` 与 `keyword=agent`
- **THEN** 返回的每个仓库主语言为 Rust，且全名或描述包含 `agent`

#### Scenario: 无匹配结果

- **WHEN** 筛选条件没有匹配到任何仓库
- **THEN** 系统返回空数组与 `total=0`，而不是报错

#### Scenario: 合法的特殊语言与关键字

- **WHEN** 请求 `language=C++`、`language=Jupyter%20Notebook`、`topic=machine-learning` 或 `keyword=next.js`
- **THEN** 参数通过校验并正常按筛选语义返回结果

#### Scenario: 筛选参数超长

- **WHEN** `language`、`topic` 或 `keyword` 去除首尾空白后长度超过 64 个字符
- **THEN** 系统返回 400 与可读错误信息，且不发起任何上游请求

#### Scenario: 筛选参数包含非法字符

- **WHEN** `language=Go%3Cscript%3E`、`topic=bad%20topic` 或 `keyword=hello%3Bdrop`
- **THEN** 系统返回 400 与可读错误信息，且不发起任何上游请求

## ADDED Requirements

### Requirement: 公开榜单接口速率限制

公开的 `GET /api/rankings` MUST 在进入边缘缓存与业务逻辑之前按客户端 IP 做速率限制。默认每个 IP 每 60 秒窗口最多 120 次请求；客户端 IP 优先取 `cf-connecting-ip`，没有时取 `x-forwarded-for` 第一段，都没有时归并为 `unknown`。超过限制时 MUST 返回 429 JSON 错误响应并携带以秒为单位的 `Retry-After` 响应头，且 MUST NOT 读取数据库、请求上游或写入边缘缓存。速率计数表 MUST 有容量上限（最多 5000 个 IP），达到上限时清理过期窗口并按插入顺序淘汰最旧条目。由于当前部署无独立限流基础设施，进程内计数是 per-isolate 的最佳努力限制，多实例下总量上限会按实例数近似放大；该取舍 MUST 在代码注释与部署文档中说明。

#### Scenario: 窗口内未超限

- **WHEN** 同一 IP 在 60 秒窗口内请求 `/api/rankings` 不超过 120 次
- **THEN** 请求正常进入榜单计算流程并返回 200

#### Scenario: 触发限流

- **WHEN** 同一 IP 在 60 秒窗口内第 121 次请求 `/api/rankings`
- **THEN** 系统返回 429、响应体包含可读中文错误信息、`Retry-After` 为正整数秒，且本次请求不读取数据库/上游

#### Scenario: 窗口重置

- **WHEN** 计数窗口结束后同一 IP 再次请求
- **THEN** 计数重置，请求重新被放行
