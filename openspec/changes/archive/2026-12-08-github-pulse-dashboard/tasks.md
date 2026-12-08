# Tasks

## 1. 项目脚手架

- [x] 1.1 初始化 Next.js 15 + TypeScript 项目（App Router、`src/` 目录、Tailwind CSS），配置 `next/font`、路径别名 `@/*`，验证 `npm run dev` 可启动并渲染首页
- [x] 1.2 安装 `echarts`、`cheerio`、`better-sqlite3`、`next-themes`、`zod`，验证 `npm run build` 通过
- [x] 1.3 建立目录结构 `src/lib/{github,db,cache,rankings}`、`src/components/{charts,ui}`、`src/app/api`，并添加 `.env.example`（`GITHUB_TOKEN` 可选）与 `README.md`，验证文档中的命令可原样执行

## 2. 数据采集与缓存

- [x] 2.1 实现 Trending 解析器 `src/lib/github/trending.ts`：支持 daily/weekly/monthly，提取 fullName、description、language、currentStars、forks、starsDelta，并保存一份 HTML fixture 用于测试
- [x] 2.2 为 Trending 解析器编写单元测试，覆盖正常解析、空页面、结构变更三种情况，验证 `npm test` 通过
- [x] 2.3 实现 Search API 客户端 `src/lib/github/search.ts`：支持 created/language/topic 查询、`per_page<=100`、超时与 403/429 处理，验证用真实请求能取回 ≥1 条结果
- [x] 2.4 实现 HTTP 缓存 `src/lib/cache`：SQLite `http_cache` 表 + 进程内 TTL 缓存，Trending 10 分钟 / Search 6 小时，失败时返回 stale 数据，验证命中缓存时上游调用次数不增加
- [x] 2.5 实现仓库快照存储 `src/lib/db`：`repos`、`snapshots` 表与幂等 upsert，验证同一天重复写入只保留一条记录

## 3. 榜单与增量计算

- [x] 3.1 实现增量计算：快照覆盖窗口时用差值，否则回退 Trending 增量，否则标记 `insufficient`，验证三种来源的单元测试均通过
- [x] 3.2 实现 `GET /api/rankings`：支持 window/dimension/language/topic/keyword/limit，返回 items/total/limit/window/deltaSource/coverageDays，验证非法 window 返回 400
- [x] 3.3 实现语言、topic、owner 聚合与稳定排序（主指标 → 当前 star → fullName），验证并列场景的排序测试通过
- [x] 3.4 实现 `GET /api/repos/[...slug]` 与 `GET /api/history`（仓库详情与快照序列），验证无快照时返回空序列而非报错
- [x] 3.5 实现 `POST /api/snapshot` 与 `npm run snapshot` 脚本（含防重入锁），验证连续调用两次不会产生重复快照

## 4. 图表组件

- [x] 4.1 封装 ECharts 按需引入与主题适配的 `<Chart>` 基础组件，验证亮暗切换时图表配色随之更新
- [x] 4.2 实现增量排行条形图与语言分布环形图，验证空榜单时显示空态而非零值图形
- [x] 4.3 实现 star 对数分箱直方图与年龄-热度散点图，验证缺 `createdAt` 的仓库被排除并显示排除数量
- [x] 4.4 实现趋势面积图（历史不足 2 点时显示占位）与双仓库对比雷达图（6 维归一化），验证对应交互与图例
- [x] 4.5 为图表数据转换函数（分箱、归一化、聚合）编写单元测试，验证 `npm test` 通过

## 5. 页面与交互

- [x] 5.1 搭建仪表盘页面骨架：工具栏（标题、窗口切换、主题切换、更新时间）、图表网格、榜单表格，验证 1440px 与 390px 两种宽度下布局符合预期
- [x] 5.2 实现基于 URL search params 的全局筛选与「清除筛选」，验证刷新/复制链接后筛选状态一致
- [x] 5.3 实现仓库详情抽屉（描述、指标、topics、历史趋势、GitHub 外链），验证从榜单与图表均可打开且不丢失筛选
- [x] 5.4 实现骨架屏、错误重试、空态与 `stale` 过期提示，验证断网或无效 token 时页面其余区域仍可用
- [x] 5.5 接入 `next-themes` 明暗主题并持久化选择，验证刷新后主题保持

## 6. 集成验证

- [x] 6.1 运行 `npm run build` 与 `npm test`，验证全部通过且无 TypeScript 错误
- [x] 6.2 在无 `GITHUB_TOKEN` 条件下启动应用，验证首页能展示 Trending 榜单数据、图表渲染且过期提示逻辑正确
- [x] 6.3 更新 `README.md`：记录架构、数据源与口径、环境变量、快照 cron 配置，验证文档中的每条命令可执行

## Workflow follow-up

- 按 OpenSpec 流程归档变更（`openspec archive github-pulse-dashboard`）并在归档前完成验证。
