import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXPOSE_ERROR_DETAIL_ENV } from '@/lib/api-errors';
import { SnapshotUnavailableError } from '@/lib/rankings/service';
import { POST } from './route';

/** process.env.NODE_ENV 在类型上是只读的，测试里通过可变视图临时切换环境 */
const mutableEnv = process.env as Record<string, string | undefined>;

/**
 * POST /api/snapshot 路由级单测（P1-5 / 内部 Cron 路径）。
 *
 * 验证鉴权与同源校验在路由入口的顺序和状态码映射：
 * - 跨站请求最先返回 403，即使携带正确令牌；
 * - 生产 + 非本地 Host 且未配置令牌时失败关闭返回 503，且不执行快照；
 * - 已配置令牌时缺失/错误返回 401，正确返回 200；
 * - 内部 Cron 携带令牌并传 window/universe/prune 参数时能正确透传。
 */

/** 快照与清理函数 mock：验证鉴权失败时无副作用、成功时参数透传 */
const serviceMocks = vi.hoisted(() => ({ fetchAndPersistSnapshot: vi.fn() }));
const dbMocks = vi.hoisted(() => ({ pruneHttpCache: vi.fn() }));

vi.mock('@/lib/rankings/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/rankings/service')>();
  return {
    ...actual,
    fetchAndPersistSnapshot: serviceMocks.fetchAndPersistSnapshot,
  };
});

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    pruneHttpCache: dbMocks.pruneHttpCache,
  };
});

/** 测试用共享令牌（与源码其他鉴权用例保持同一占位值） */
const TEST_TOKEN = 'secret-token';

/** 构造快照 POST 请求 */
function makeRequest(
  query = '',
  headers: Record<string, string> = {},
  body?: unknown,
): Request {
  return new Request(`https://pulse.example.com/api/snapshot${query}`, {
    method: 'POST',
    headers: { host: 'pulse.example.com', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** 保存并恢复鉴权相关环境变量，避免污染其他用例 */
const originalEnv = {
  NEXTJS_ENV: process.env.NEXTJS_ENV,
  SNAPSHOT_TOKEN: process.env.SNAPSHOT_TOKEN,
  ALLOW_INSECURE_SNAPSHOT: process.env.ALLOW_INSECURE_SNAPSHOT,
};

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.NEXTJS_ENV;
  delete process.env.SNAPSHOT_TOKEN;
  delete process.env.ALLOW_INSECURE_SNAPSHOT;
  serviceMocks.fetchAndPersistSnapshot.mockResolvedValue({
    window: 'daily',
    date: '2026-01-01',
    repos: 1,
    snapshots: 1,
    sources: { trending: true, search: true },
    enriched: { attempted: 0, succeeded: 0, failed: 0, skipped: 0, budgetExhausted: false },
    universe: null,
  });
  dbMocks.pruneHttpCache.mockResolvedValue(undefined);
});

afterEach(() => {
  if (originalEnv.NEXTJS_ENV === undefined) delete process.env.NEXTJS_ENV;
  else process.env.NEXTJS_ENV = originalEnv.NEXTJS_ENV;
  if (originalEnv.SNAPSHOT_TOKEN === undefined) delete process.env.SNAPSHOT_TOKEN;
  else process.env.SNAPSHOT_TOKEN = originalEnv.SNAPSHOT_TOKEN;
  if (originalEnv.ALLOW_INSECURE_SNAPSHOT === undefined) delete process.env.ALLOW_INSECURE_SNAPSHOT;
  else process.env.ALLOW_INSECURE_SNAPSHOT = originalEnv.ALLOW_INSECURE_SNAPSHOT;
});

describe('POST /api/snapshot 鉴权与内部 Cron 路径（P1-5）', () => {
  it('生产环境非本地 Host 未配置令牌时返回 503，且不执行快照', async () => {
    process.env.NEXTJS_ENV = 'production';

    const response = await POST(makeRequest('', { host: 'pulse.example.com' }));

    expect(response.status).toBe(503);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toContain('SNAPSHOT_TOKEN');
    expect(serviceMocks.fetchAndPersistSnapshot).not.toHaveBeenCalled();
  });

  it('生产环境本地 Host 未配置令牌时放行并记录一次配置警告', async () => {
    process.env.NEXTJS_ENV = 'production';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await POST(makeRequest('', { host: 'localhost:3000' }));
    const warned = warn.mock.calls.some(([message]) =>
      String(message).includes('未配置 SNAPSHOT_TOKEN'),
    );
    warn.mockRestore();

    expect(response.status).toBe(200);
    expect(serviceMocks.fetchAndPersistSnapshot).toHaveBeenCalledTimes(1);
    expect(warned).toBe(true);
  });

  it('生产环境显式 ALLOW_INSECURE_SNAPSHOT=1 时放行，否则失败关闭', async () => {
    process.env.NEXTJS_ENV = 'production';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const denied = await POST(makeRequest('', { host: 'pulse.example.com' }));
    expect(denied.status).toBe(503);

    process.env.ALLOW_INSECURE_SNAPSHOT = '1';
    const allowed = await POST(makeRequest('', { host: 'pulse.example.com' }));
    warn.mockRestore();
    expect(allowed.status).toBe(200);
    expect(serviceMocks.fetchAndPersistSnapshot).toHaveBeenCalledTimes(1);
  });

  it('已配置令牌时缺失/错误返回 401 且不执行快照，正确令牌返回 200', async () => {
    process.env.SNAPSHOT_TOKEN = TEST_TOKEN;

    const missing = await POST(makeRequest());
    expect(missing.status).toBe(401);

    const wrong = await POST(makeRequest('', { authorization: 'Bearer wrong-token' }));
    expect(wrong.status).toBe(401);
    expect(serviceMocks.fetchAndPersistSnapshot).not.toHaveBeenCalled();

    const ok = await POST(makeRequest('', { authorization: `Bearer ${TEST_TOKEN}` }));
    expect(ok.status).toBe(200);
    expect(serviceMocks.fetchAndPersistSnapshot).toHaveBeenCalledTimes(1);
  });

  it('跨站请求即使携带正确令牌也最先返回 403，不执行快照', async () => {
    process.env.SNAPSHOT_TOKEN = TEST_TOKEN;

    const response = await POST(
      makeRequest('', {
        origin: 'https://evil.example',
        authorization: `Bearer ${TEST_TOKEN}`,
      }),
    );

    expect(response.status).toBe(403);
    expect(serviceMocks.fetchAndPersistSnapshot).not.toHaveBeenCalled();
  });

  it('内部 Cron 携带令牌与 window/universe/prune 参数时正确透传并清理缓存', async () => {
    process.env.SNAPSHOT_TOKEN = TEST_TOKEN;

    const response = await POST(
      makeRequest(
        '?window=daily&universe=1&prune=1',
        { authorization: `Bearer ${TEST_TOKEN}` },
        { universe: false },
      ),
    );

    expect(response.status).toBe(200);
    // 查询串优先于请求体：universe=1 覆盖 body.universe=false
    expect(serviceMocks.fetchAndPersistSnapshot).toHaveBeenCalledWith('daily', true);
    expect(dbMocks.pruneHttpCache).toHaveBeenCalledTimes(1);
    const body = (await response.json()) as { ok?: boolean; window?: string };
    expect(body).toMatchObject({ ok: true, window: 'daily' });
  });
});


describe('POST /api/snapshot 参数校验与内部错误脱敏（P2-1 / P2-14）', () => {
  const originalExpose = process.env[EXPOSE_ERROR_DETAIL_ENV];
  const originalNodeEnv = process.env.NODE_ENV;
  const originalToken = process.env.SNAPSHOT_TOKEN;

  afterEach(() => {
    if (originalExpose === undefined) delete process.env[EXPOSE_ERROR_DETAIL_ENV];
    else process.env[EXPOSE_ERROR_DETAIL_ENV] = originalExpose;
    mutableEnv.NODE_ENV = originalNodeEnv;
    if (originalToken === undefined) delete process.env.SNAPSHOT_TOKEN;
    else process.env.SNAPSHOT_TOKEN = originalToken;
    vi.restoreAllMocks();
  });

  it('两条上游全部失败时保留 503 公开语义与 sources', async () => {
    serviceMocks.fetchAndPersistSnapshot.mockRejectedValueOnce(
      new SnapshotUnavailableError('daily', { trending: false, search: false }),
    );

    const response = await POST(makeRequest('?window=daily'));
    const body = (await response.json()) as {
      ok?: boolean;
      error?: string;
      sources?: { trending: boolean; search: boolean };
    };

    expect(response.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.error).toContain('快照窗口 "daily"');
    expect(body.sources).toEqual({ trending: false, search: false });
  });

  it('查询串 window/universe 非法时返回 400，且不调用快照 service', async () => {
    const badWindow = await POST(makeRequest('?window=yearly'));
    expect(badWindow.status).toBe(400);
    expect(((await badWindow.json()) as { error?: string }).error).toContain('非法 window');

    const badUniverse = await POST(makeRequest('?universe=yes'));
    expect(badUniverse.status).toBe(400);
    expect(((await badUniverse.json()) as { error?: string }).error).toContain('非法 universe');

    const badBody = await POST(makeRequest('', {}, { window: 'yearly' }));
    expect(badBody.status).toBe(400);

    expect(serviceMocks.fetchAndPersistSnapshot).not.toHaveBeenCalled();
  });

  it('未预期异常在生产环境返回 500 通用错误与 requestId，不回显 detail', async () => {
    mutableEnv.NODE_ENV = 'production';
    process.env.SNAPSHOT_TOKEN = TEST_TOKEN;
    serviceMocks.fetchAndPersistSnapshot.mockRejectedValueOnce(
      new Error('D1_ERROR: secret snapshot write'),
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await POST(
      makeRequest('?window=daily', { authorization: `Bearer ${TEST_TOKEN}` }),
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(500);
    expect(body.error).toBe('快照写入失败');
    expect(typeof body.requestId).toBe('string');
    expect(body.detail).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('secret snapshot write');
    expect(String(log.mock.calls[0][0])).toContain('api/snapshot');
    expect(String(log.mock.calls[0][0])).toContain(`requestId=${body.requestId as string}`);
  });

  it('显式开发开关开启时回显 detail', async () => {
    mutableEnv.NODE_ENV = 'test';
    process.env[EXPOSE_ERROR_DETAIL_ENV] = '1';
    serviceMocks.fetchAndPersistSnapshot.mockRejectedValueOnce(new Error('本地调试细节'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await POST(makeRequest('?window=daily'));
    const body = (await response.json()) as { detail?: string };

    expect(response.status).toBe(500);
    expect(body.detail).toBe('本地调试细节');
  });
});
