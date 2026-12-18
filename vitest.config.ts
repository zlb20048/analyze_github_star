import path from 'node:path';
import { defineConfig } from 'vitest/config';

/**
 * Vitest 只跑 `src/**` 与 `scripts/**` 下的单元测试。
 *
 * 必须显式限定范围：Vitest 默认把所有 `*.spec.ts` 都当测试文件，
 * 而 `e2e/dashboard.spec.ts` 是 Playwright 用例，被 Vitest 加载会直接报
 * 「Playwright Test did not expect test.describe() to be called here」。
 *
 * 同时补齐 Next.js 的 `@/*` 路径别名，让 API 路由测试可以直接 import
 * `src/app/api` 下的 route.ts，从而验证限流/鉴权等中间件在路由入口的执行顺序。
 */
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  test: {
    include: ['src/**/*.test.ts', 'scripts/**/*.test.ts'],
  },
});
