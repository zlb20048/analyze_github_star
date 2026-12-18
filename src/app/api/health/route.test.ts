import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route';

/**
 * GET /api/health 路由级单测（P1-5）。
 *
 * 验证健康响应在保留既有字段的同时透出配置告警，且任何情况下不泄漏令牌值；
 * 数据库探测失败时仍返回 503，不把配置告警混入故障响应。
 */

/** 数据库统计 mock：只替换统计函数，不触碰真实 D1/SQLite */
const dbMocks = vi.hoisted(() => ({
  getDbStats: vi.fn(),
  getDeltaRanksStats: vi.fn(),
}));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    getDbStats: dbMocks.getDbStats,
    getDeltaRanksStats: dbMocks.getDeltaRanksStats,
  };
});

/** 测试用共享令牌（与源码其他鉴权用例保持同一占位值） */
const TEST_TOKEN = 'secret-token';

const originalToken = process.env.SNAPSHOT_TOKEN;

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.SNAPSHOT_TOKEN;
  dbMocks.getDbStats.mockResolvedValue({
    repos: 2,
    snapshots: 3,
    ranks: 1,
    cacheLive: 1,
    cacheExpired: 0,
    lastSnapshotDate: '2026-01-01',
  });
  dbMocks.getDeltaRanksStats.mockResolvedValue({ dates: 1, rows: 2, latestDate: '2026-01-01' });
});

afterEach(() => {
  if (originalToken === undefined) delete process.env.SNAPSHOT_TOKEN;
  else process.env.SNAPSHOT_TOKEN = originalToken;
});

describe('GET /api/health 配置告警（P1-5）', () => {
  it('未配置 SNAPSHOT_TOKEN 时 200 响应包含 SNAPSHOT_TOKEN_MISSING 告警', async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ok: boolean;
      checkedAt: string;
      db: { repos: number; deltaRanks: { latestDate: string } };
      warnings: Array<{ code: string; message: string }>;
    };
    expect(body.ok).toBe(true);
    expect(body.db).toMatchObject({ repos: 2, deltaRanks: { latestDate: '2026-01-01' } });
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0].code).toBe('SNAPSHOT_TOKEN_MISSING');
    expect(body.warnings[0].message).toContain('SNAPSHOT_TOKEN');
  });

  it('已配置 SNAPSHOT_TOKEN 时 warnings 为空且响应不包含令牌值', async () => {
    process.env.SNAPSHOT_TOKEN = TEST_TOKEN;

    const response = await GET();
    const raw = await response.text();

    expect(response.status).toBe(200);
    expect(JSON.parse(raw).warnings).toEqual([]);
    expect(raw).not.toContain(TEST_TOKEN);
  });

  it('数据库探测失败时返回 503 脱敏响应与 requestId，不返回 warnings/detail', async () => {
    dbMocks.getDbStats.mockRejectedValueOnce(new Error('D1_ERROR: secret db down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await GET();
    const call = error.mock.calls[0];
    error.mockRestore();

    expect(response.status).toBe(503);
    const body = (await response.json()) as {
      ok: boolean;
      error?: string;
      requestId?: string;
      detail?: string;
      warnings?: unknown;
    };
    expect(body.ok).toBe(false);
    expect(body.error).toBe('数据库不可用');
    expect(typeof body.requestId).toBe('string');
    expect(body.detail).toBeUndefined();
    expect(body.warnings).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('secret db down');
    expect(String(call?.[0])).toContain('api/health');
    expect(String(call?.[0])).toContain(`requestId=${body.requestId as string}`);
  });
});
