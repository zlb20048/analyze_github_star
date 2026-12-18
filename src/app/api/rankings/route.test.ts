import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXPOSE_ERROR_DETAIL_ENV } from '@/lib/api-errors';
import { HistoricalAllWindowUnsupportedError, InvalidQueryError } from '@/lib/rankings/service';
import { enforceRateLimit, resetRateLimitState } from '@/lib/rate-limit';
import { GET } from './route';

/** process.env.NODE_ENV 在类型上是只读的，测试里通过可变视图临时切换环境 */
const mutableEnv = process.env as Record<string, string | undefined>;

/**
 * GET /api/rankings 路由级单测（P1-6）。
 *
 * 验证路由入口的中间件顺序与错误映射：限流必须在边缘缓存与业务计算之前，
 * 超限请求返回 429 且不触达 service、不读写边缘缓存；非法筛选参数映射为 400。
 * 业务 service 用 mock 替代，避免触发 D1/上游；边缘缓存使用内存假 Cache API。
 */

/** service mock：只替换数据查询函数，保留错误类供 instanceof 判断 */
const serviceMocks = vi.hoisted(() => ({
  getDashboardData: vi.fn(),
  getHistoricalDashboardData: vi.fn(),
}));

vi.mock('@/lib/rankings/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/rankings/service')>();
  return {
    ...actual,
    getDashboardData: serviceMocks.getDashboardData,
    getHistoricalDashboardData: serviceMocks.getHistoricalDashboardData,
  };
});

/** 内存版边缘缓存，记录 match/put 次数以验证限流短路时机 */
function createFakeEdgeCache() {
  const store = new Map<string, Response>();
  const stats = { matchCalls: 0, putCalls: 0 };
  return {
    store,
    stats,
    async match(request: Request) {
      stats.matchCalls += 1;
      return store.get(request.url)?.clone();
    },
    async put(request: Request, response: Response) {
      stats.putCalls += 1;
      store.set(request.url, response.clone());
    },
  };
}

let fakeCache: ReturnType<typeof createFakeEdgeCache>;

/** 构造带指定客户端 IP 的榜单请求 */
function makeRequest(query: string, ip = '203.0.113.10'): Request {
  return new Request(`https://pulse.test/api/rankings${query}`, {
    headers: { 'cf-connecting-ip': ip },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitState();
  fakeCache = createFakeEdgeCache();
  // 路由内的 withEdgeCache 默认读取 globalThis.caches.default
  (globalThis as { caches?: unknown }).caches = { default: fakeCache };
  serviceMocks.getDashboardData.mockResolvedValue({ window: 'weekly', items: [], total: 0 });
  serviceMocks.getHistoricalDashboardData.mockResolvedValue({
    window: 'weekly',
    items: [],
    total: 0,
  });
});

afterEach(() => {
  delete (globalThis as { caches?: unknown }).caches;
  resetRateLimitState();
});

describe('GET /api/rankings 限流与筛选校验（P1-6）', () => {
  it('第 121 次请求返回 429 与 Retry-After，且不触达 service、不读写边缘缓存', async () => {
    for (let i = 0; i < 120; i += 1) {
      const response = await GET(makeRequest('?window=weekly'));
      expect(response.status).toBe(200);
      // 消费响应体，避免假缓存中的 clone 保留未读流
      await response.arrayBuffer();
    }
    const callsBeforeBlocked = serviceMocks.getDashboardData.mock.calls.length;
    const { matchCalls, putCalls } = fakeCache.stats;

    const blocked = await GET(makeRequest('?window=weekly'));

    expect(blocked.status).toBe(429);
    const retryAfter = Number(blocked.headers.get('retry-after'));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(blocked.headers.get('x-edge-cache')).toBeNull();
    const body = (await blocked.json()) as { error?: string };
    expect(body.error).toContain('请求过于频繁');
    // 限流命中后立即返回：既不进入边缘缓存，也不触发业务查询
    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(callsBeforeBlocked);
    expect(fakeCache.stats.matchCalls).toBe(matchCalls);
    expect(fakeCache.stats.putCalls).toBe(putCalls);

    // 路由使用独立的 rankings 桶：耗尽后同 IP 的 repos/default 桶仍可用
    const scopeHeaders = new Headers({ 'cf-connecting-ip': '203.0.113.10' });
    expect(enforceRateLimit(scopeHeaders, 'repos')).toBeNull();
    expect(enforceRateLimit(scopeHeaders, 'default')).toBeNull();
    expect(enforceRateLimit(scopeHeaders, 'rankings')?.status).toBe(429);
  });

  it('筛选参数超过 64 字符时返回 400，且不调用业务 service、不写边缘缓存', async () => {
    const response = await GET(makeRequest(`?language=${'a'.repeat(65)}`));

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toContain('非法 language');
    expect(serviceMocks.getDashboardData).not.toHaveBeenCalled();
    expect(fakeCache.store.size).toBe(0);
    expect(fakeCache.stats.putCalls).toBe(0);
  });

  it('筛选参数包含非法字符时 service 抛 InvalidQueryError，路由映射为 400', async () => {
    serviceMocks.getDashboardData.mockRejectedValueOnce(
      new InvalidQueryError('非法 keyword：包含不允许的字符'),
    );

    const response = await GET(makeRequest(`?keyword=${encodeURIComponent('hello;drop')}`));

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toContain('非法 keyword');
    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(1);
    // 400 不是成功响应，不应写入边缘缓存
    expect(fakeCache.store.size).toBe(0);
  });
});

describe('GET /api/rankings 历史 all 窗口（P1-4）', () => {
  it('历史 date+window=all 的专用错误映射为 400 与清晰文案，validWindows 不含 all', async () => {
    serviceMocks.getHistoricalDashboardData.mockRejectedValueOnce(
      new HistoricalAllWindowUnsupportedError(),
    );

    const response = await GET(makeRequest('?date=2026-12-09&window=all'));

    expect(response.status).toBe(400);
    const body = (await response.json()) as {
      error?: string;
      validWindows?: string[];
      validDimensions?: string[];
    };
    expect(body.error).toContain('历史快照');
    expect(body.error).toContain('全部时间');
    // 历史错误里不应把 all 再列为合法窗口，避免自相矛盾
    expect(body.validWindows).toEqual(['daily', 'weekly', 'monthly']);
    expect(body.validDimensions).toBeDefined();
    expect(serviceMocks.getHistoricalDashboardData).toHaveBeenCalledTimes(1);
    expect(serviceMocks.getHistoricalDashboardData).toHaveBeenCalledWith(
      expect.objectContaining({ date: '2026-12-09', window: 'all' }),
    );
    expect(serviceMocks.getDashboardData).not.toHaveBeenCalled();
    // 400 不是成功响应，不应写入边缘缓存
    expect(fakeCache.store.size).toBe(0);
    expect(fakeCache.stats.putCalls).toBe(0);
  });

  it('历史 date+window=all 不会走 404（服务层错误类型决定映射，而不是「该日期没有快照」）', async () => {
    serviceMocks.getHistoricalDashboardData.mockRejectedValueOnce(
      new HistoricalAllWindowUnsupportedError(),
    );

    const response = await GET(makeRequest('?date=1999-01-01&window=all'));

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string; date?: string };
    expect(body.date).toBeUndefined();
    expect(fakeCache.store.size).toBe(0);
    expect(fakeCache.stats.putCalls).toBe(0);
  });

  it('实时 window=all 仍正常查询并返回 200（历史限制不影响实时）', async () => {
    serviceMocks.getDashboardData.mockResolvedValueOnce({
      window: 'all',
      items: [],
      total: 0,
    });

    const response = await GET(makeRequest('?window=all'));

    expect(response.status).toBe(200);
    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(1);
    expect(serviceMocks.getDashboardData).toHaveBeenCalledWith(
      expect.objectContaining({ window: 'all' }),
    );
    expect(serviceMocks.getHistoricalDashboardData).not.toHaveBeenCalled();
    const body = (await response.json()) as { window?: string };
    expect(body.window).toBe('all');
  });
});


describe('GET /api/rankings 内部错误脱敏（P2-1）', () => {
  const originalExpose = process.env[EXPOSE_ERROR_DETAIL_ENV];
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (originalExpose === undefined) delete process.env[EXPOSE_ERROR_DETAIL_ENV];
    else process.env[EXPOSE_ERROR_DETAIL_ENV] = originalExpose;
    mutableEnv.NODE_ENV = originalNodeEnv;
    vi.restoreAllMocks();
  });

  it('生产环境返回 500 通用错误与 requestId，不回显 detail，且不写入边缘缓存', async () => {
    mutableEnv.NODE_ENV = 'production';
    serviceMocks.getDashboardData.mockRejectedValueOnce(new Error('D1_ERROR: secret ranking query'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await GET(makeRequest('?window=weekly'));
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(500);
    expect(body.error).toBe('生成榜单失败');
    expect(typeof body.requestId).toBe('string');
    expect(body.detail).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('secret ranking query');
    expect(fakeCache.store.size).toBe(0);
    expect(fakeCache.stats.putCalls).toBe(0);
    const message = String(log.mock.calls[0][0]);
    expect(message).toContain('api/rankings');
    expect(message).toContain(`requestId=${body.requestId as string}`);
  });

  it('显式开发开关 EXPOSE_ERROR_DETAIL=1 且非生产时回显 detail', async () => {
    mutableEnv.NODE_ENV = 'test';
    process.env[EXPOSE_ERROR_DETAIL_ENV] = '1';
    serviceMocks.getDashboardData.mockRejectedValueOnce(new Error('本地调试细节'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await GET(makeRequest('?window=weekly'));
    const body = (await response.json()) as { detail?: string };

    expect(response.status).toBe(500);
    expect(body.detail).toBe('本地调试细节');
  });
});
