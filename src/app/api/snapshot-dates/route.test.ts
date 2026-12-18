import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXPOSE_ERROR_DETAIL_ENV } from '@/lib/api-errors';
import { GET } from './route';

/** process.env.NODE_ENV 在类型上是只读的，测试里通过可变视图临时切换环境 */
const mutableEnv = process.env as Record<string, string | undefined>;

/**
 * GET /api/snapshot-dates 路由级单测（P2-14 / P2-1）。
 * 覆盖成功返回日期列表与数据库读取失败时 500 脱敏（requestId + 日志）。
 */

const dbMocks = vi.hoisted(() => ({ getRanksDates: vi.fn() }));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    getRanksDates: dbMocks.getRanksDates,
  };
});

const originalExpose = process.env[EXPOSE_ERROR_DETAIL_ENV];
const originalNodeEnv = process.env.NODE_ENV;

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.getRanksDates.mockResolvedValue(['2026-12-18', '2026-12-17']);
});

afterEach(() => {
  if (originalExpose === undefined) delete process.env[EXPOSE_ERROR_DETAIL_ENV];
  else process.env[EXPOSE_ERROR_DETAIL_ENV] = originalExpose;
  mutableEnv.NODE_ENV = originalNodeEnv;
  vi.restoreAllMocks();
});

describe('GET /api/snapshot-dates', () => {
  it('返回 ranks 表中存在的日期列表', async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ dates: ['2026-12-18', '2026-12-17'] });
  });

  it('读取失败时生产环境返回 500 通用错误与 requestId，不回显 detail', async () => {
    mutableEnv.NODE_ENV = 'production';
    dbMocks.getRanksDates.mockRejectedValueOnce(new Error('D1_ERROR: secret dates query'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await GET();
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(500);
    expect(body.error).toBe('读取快照日期失败');
    expect(typeof body.requestId).toBe('string');
    expect(body.detail).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('secret dates query');
    expect(String(log.mock.calls[0][0])).toContain('api/snapshot-dates');
    expect(String(log.mock.calls[0][0])).toContain(`requestId=${body.requestId as string}`);
  });
});
