import { defineConfig } from '@playwright/test';

/**
 * 端到端冒烟测试配置。
 *
 * 为什么要有这一层：项目的 110 个用例全在 lib 层（增量口径、缓存、SQL 语义），
 * 而历史上真正让用户抓狂的故障都发生在「页面能不能拿到数据」这一段——
 * 上游超时、ECharts 阻塞模块求值、非 localhost 的 HMR 被拦截，
 * 任何一个都会让界面永远停在骨架屏，而单元测试全绿。
 *
 * 约定：
 * - 默认用系统 Chrome（`channel: 'chrome'`），不下载 Playwright 自带浏览器；
 * - 未设置 `E2E_BASE_URL` 时使用本地 3000 端口：已有 dev server 就直接复用，
 *   否则由 Playwright 拉起。Next 16 不允许同一目录并行跑两个 dev server，
 *   所以不能像常见做法那样另开 3100 端口；
 * - 设置 `E2E_BASE_URL` 时直接打远端（如 Cloudflare 部署地址），不再起本地服务。
 */
const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';

export default defineConfig({
  testDir: './e2e',
  // 首屏要等上游抓取（冷缓存可达 10s+）和 ECharts 懒加载，给足余量
  timeout: 90_000,
  expect: { timeout: 25_000 },
  // 用例之间有先后依赖（先有数据，再切窗口），串行执行
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL,
    channel: 'chrome',
    locale: 'zh-CN',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        command: 'next dev -p 3000',
        url: 'http://localhost:3000',
        reuseExistingServer: true,
        timeout: 120_000,
      },
});
