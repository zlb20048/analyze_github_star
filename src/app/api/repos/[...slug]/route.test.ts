import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXPOSE_ERROR_DETAIL_ENV } from '@/lib/api-errors';
import { enforceRateLimit, resetRateLimitState } from '@/lib/rate-limit';
import { GET } from './route';

/** process.env.NODE_ENV 在类型上是只读的，测试里通过可变视图临时切换环境 */
const mutableEnv = process.env as Record<string, string | undefined>;

/**
 * GET /api/repos/[...slug] 路由级单测（P2-14 / 遗留 c / P2-2 / P2-1）。
 *
 * 验证限流在参数解析与 service 之前短路、slug 统一校验拒绝点段与超长输入、
 * InvalidQueryError 映射 400、未收录 404，以及内部错误脱敏与 requestId。
 */

const serviceMocks = vi.hoisted(() => ({ getRepoDetail: vi.fn() }));

vi.mock('@/lib/rankings/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/rankings/service')>();
  return {
    ...actual,
    getRepoDetail: serviceMocks.getRepoDetail,
  };
});

const sampleDetail = {
  repo: {
    fullName: 'owner/repo',
    owner: 'owner',
    name: 'repo',
    description: 'desc',
    language: 'TypeScript',
    stars: 100,
    forks: 1,
    issues: 1,
    createdAt: '2020-01-01T00:00:00Z',
    pushedAt: '2026-01-01T00:00:00Z',
    license: 'MIT',
    topics: [],
    url: 'https://github.com/owner/repo',
    avatarUrl: '',
  },
  window: 'weekly' as const,
  history: [],
  delta: null,
  deltaSource: 'insufficient' as const,
};

async function invoke(
  slug: string[],
  query = '',
  headers: Record<string, string> = {},
): Promise<Response> {
  const request = new Request(`https://pulse.test/api/repos/detail${query}`, { headers });
  return GET(request, { params: Promise.resolve({ slug }) });
}

const originalExpose = process.env[EXPOSE_ERROR_DETAIL_ENV];
const originalNodeEnv = process.env.NODE_ENV;

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitState();
  serviceMocks.getRepoDetail.mockResolvedValue(sampleDetail);
});

afterEach(() => {
  resetRateLimitState();
  if (originalExpose === undefined) delete process.env[EXPOSE_ERROR_DETAIL_ENV];
  else process.env[EXPOSE_ERROR_DETAIL_ENV] = originalExpose;
  mutableEnv.NODE_ENV = originalNodeEnv;
  vi.restoreAllMocks();
});

describe('GET /api/repos 路径校验与结果映射', () => {
  it('合法 owner/name 调用 service 并返回 200，window 参数透传', async () => {
    const response = await invoke(['owner', 'repo'], '?window=monthly');
    const body = (await response.json()) as { fullName: string; window: string };

    expect(response.status).toBe(200);
    expect(serviceMocks.getRepoDetail).toHaveBeenCalledWith('owner/repo', 'monthly');
    expect(body.fullName).toBe('owner/repo');
    expect(body.window).toBe('weekly');
  });

  it('未收录仓库返回 404', async () => {
    serviceMocks.getRepoDetail.mockResolvedValueOnce(null);

    const response = await invoke(['owner', 'missing']);

    expect(response.status).toBe(404);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toContain('未找到仓库 owner/missing');
  });

  it('合法点开头仓库名（如 .github）可正常调用 service', async () => {
    serviceMocks.getRepoDetail.mockResolvedValueOnce({
      ...sampleDetail,
      repo: { ...sampleDetail.repo, fullName: 'github/.github', name: '.github' },
    });

    const response = await invoke(['github', '.github']);

    expect(response.status).toBe(200);
    expect(serviceMocks.getRepoDetail).toHaveBeenCalledWith('github/.github', undefined);
  });

  it('非法 slug（段数/空段/点段/owner 首尾连字符/超长）返回 400 且不调用 service', async () => {
    const invalidSlugs: string[][] = [
      [],
      ['owner'],
      ['owner', 'repo', 'extra'],
      ['', 'repo'],
      ['owner', ''],
      ['owner', '..'],
      ['..', 'repo'],
      ['owner', '.'],
      ['-owner', 'repo'],
      ['owner-', 'repo'],
      ['owner_', 'repo'],
      ['owner', 'bad name'],
      ['a'.repeat(40), 'repo'],
      ['owner', 'b'.repeat(101)],
    ];
    for (const slug of invalidSlugs) {
      const response = await invoke(slug);
      expect(response.status, slug.join('/')).toBe(400);
    }
    expect(serviceMocks.getRepoDetail).not.toHaveBeenCalled();
  });

  it('service 抛 InvalidQueryError 时映射 400', async () => {
    const { InvalidQueryError } = await import('@/lib/rankings/service');
    serviceMocks.getRepoDetail.mockRejectedValueOnce(new InvalidQueryError('非法 window'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await invoke(['owner', 'repo'], '?window=yearly');

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toContain('非法 window');
  });
});

describe('GET /api/repos 限流（遗留 c）', () => {
  it('超限返回 429 与 Retry-After，且不调用 service', async () => {
    const headers = { 'cf-connecting-ip': '198.51.100.77' };
    // 用非法路径消耗前 120 次额度，避免 120 次成功调用产生噪音；400 同样先经过限流计数
    for (let i = 0; i < 120; i += 1) {
      const response = await invoke(['invalid'], '', headers);
      expect(response.status).toBe(400);
    }

    const blocked = await invoke(['owner', 'repo'], '', headers);

    expect(blocked.status).toBe(429);
    const retryAfter = Number(blocked.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    const body = (await blocked.json()) as { error?: string };
    expect(body.error).toContain('请求过于频繁');
    expect(serviceMocks.getRepoDetail).not.toHaveBeenCalled();

    // 路由使用独立的 repos 桶：耗尽后同 IP 的 rankings/default 桶仍可用
    const scopeHeaders = new Headers({ 'cf-connecting-ip': '198.51.100.77' });
    expect(enforceRateLimit(scopeHeaders, 'rankings')).toBeNull();
    expect(enforceRateLimit(scopeHeaders, 'default')).toBeNull();
    expect(enforceRateLimit(scopeHeaders, 'repos')?.status).toBe(429);
  });
});

describe('GET /api/repos 内部错误脱敏（P2-1）', () => {
  it('生产环境只返回通用错误与 requestId，detail 仅写服务端日志', async () => {
    mutableEnv.NODE_ENV = 'production';
    serviceMocks.getRepoDetail.mockRejectedValueOnce(new Error('D1_ERROR: secret repo detail'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await invoke(['owner', 'repo']);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(500);
    expect(body.error).toBe('读取仓库详情失败');
    expect(typeof body.requestId).toBe('string');
    expect(body.detail).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('secret repo detail');
    expect(String(log.mock.calls[0][0])).toContain('api/repos');
    expect(String(log.mock.calls[0][0])).toContain(`requestId=${body.requestId as string}`);
  });

  it('显式开发开关开启时回显 detail', async () => {
    mutableEnv.NODE_ENV = 'test';
    process.env[EXPOSE_ERROR_DETAIL_ENV] = '1';
    serviceMocks.getRepoDetail.mockRejectedValueOnce(new Error('调试细节'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await invoke(['owner', 'repo']);
    const body = (await response.json()) as { detail?: string };

    expect(response.status).toBe(500);
    expect(body.detail).toBe('调试细节');
  });
});
