import { defineConfig } from 'vitest/config';

/**
 * Vitest 只跑 `src/**` 下的单元测试。
 *
 * 必须显式限定范围：Vitest 默认把所有 `*.spec.ts` 都当测试文件，
 * 而 `e2e/dashboard.spec.ts` 是 Playwright 用例，被 Vitest 加载会直接报
 * 「Playwright Test did not expect test.describe() to be called here」。
 */
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
  },
});
