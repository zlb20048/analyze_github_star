import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXPOSE_ERROR_DETAIL_ENV } from '@/lib/api-errors';
import { GET } from './route';

/** process.env.NODE_ENV 在类型上是只读的，测试里通过可变视图临时切换环境 */
const mutableEnv = process.env as Record<string, string | undefined>;

/**
 * GET /api/history 路由级单测（P2-14 / P2-1 / P2-2）。
 *
 * 覆盖仓库全名统一校验（拒绝点段/多段/超长）、days 边界、成功透传、
 * 以及内部错误脱敏与 requestId 日志关联。
 */

const serviceMocks = vi.hoisted(() => ({ getRepoHistory: vi.fn() }));

vi.mock('@/lib/rankings/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/rankings/service')>();
  return {
    ...actual,
    getRepoHistory: serviceMocks.getRepoHistory,
  };
});

function makeRequest(query: string): Request {
  return new Request(`https://pulse.test/api/history${query}`);
}

const originalExpose = process.env[EXPOSE_ERROR_DETAIL_ENV];
const originalNodeEnv = process.env.NODE_ENV;

beforeEach(() => {
  vi.clearAllMocks();
  serviceMocks.getRepoHistory.mockResolvedValue([
    { date: '2026-12-01', stars: 100, forks: 1, issues: 1 },
  ]);
});

afterEach(() => {
  if (originalExpose === undefined) delete process.env[EXPOSE_ERROR_DETAIL_ENV];
  else process.env[EXPOSE_ERROR_DETAIL_ENV] = originalExpose;
  mutableEnv.NODE_ENV = originalNodeEnv;
  vi.restoreAllMocks();
});

describe('GET /api/history 参数校验', () => {
  it('合法 fullName 与 days 透传到 service 并返回 200', async () => {
    const response = await GET(makeRequest('?fullName=owner/repo&days=7'));
    const body = (await response.json()) as {
      fullName: string;
      days: number;
      points: unknown[];
    };

    expect(response.status).toBe(200);
    expect(serviceMocks.getRepoHistory).toHaveBeenCalledWith('owner/repo', 7);
    expect(body.fullName).toBe('owner/repo');
    expect(body.days).toBe(7);
    expect(body.points).toHaveLength(1);
  });

  it('缺省 days 默认为 30，前后空白会被裁剪', async () => {
    const response = await GET(makeRequest(`?fullName=${encodeURIComponent(' owner/repo ')}`));
    expect(response.status).toBe(200);
    expect(serviceMocks.getRepoHistory).toHaveBeenCalledWith('owner/repo', 30);
  });

  it('点开头仓库名（如 github/.github）是合法 fullName', async () => {
    const response = await GET(
      makeRequest(`?fullName=${encodeURIComponent('github/.github')}`),
    );
    expect(response.status).toBe(200);
    expect(serviceMocks.getRepoHistory).toHaveBeenCalledWith('github/.github', 30);
  });

  it('非法 fullName（点段/多段/owner 规则/超长/缺省）返回 400 且不调用 service', async () => {
    const invalidNames = [
      '',
      'owner',
      'a/b/c',
      '../repo',
      'owner/..',
      'owner/.',
      '-owner/repo',
      'owner-/repo',
      'owner_/repo',
      `${'a'.repeat(40)}/repo`,
      `owner/${'b'.repeat(101)}`,
      'owner/bad name',
    ];
    for (const fullName of invalidNames) {
      const query = fullName ? `?fullName=${encodeURIComponent(fullName)}` : '';
      const response = await GET(makeRequest(query));
      expect(response.status, fullName || '(missing)').toBe(400);
    }
    expect(serviceMocks.getRepoHistory).not.toHaveBeenCalled();
  });

  it('非法 days（越界或非数字）返回 400 且不调用 service', async () => {
    for (const days of ['0', '366', 'abc', '1.5']) {
      const response = await GET(makeRequest(`?fullName=owner/repo&days=${days}`));
      expect(response.status, days).toBe(400);
    }
    expect(serviceMocks.getRepoHistory).not.toHaveBeenCalled();
  });
});

describe('GET /api/history 内部错误脱敏（P2-1）', () => {
  it('生产环境返回通用错误与 requestId，不回显 detail，并记录原始异常日志', async () => {
    mutableEnv.NODE_ENV = 'production';
    serviceMocks.getRepoHistory.mockRejectedValueOnce(new Error('D1_ERROR: secret internals'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await GET(makeRequest('?fullName=owner/repo'));
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(500);
    expect(body.error).toBe('读取快照历史失败');
    expect(typeof body.requestId).toBe('string');
    expect(body.detail).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('secret internals');
    expect(String(log.mock.calls[0][0])).toContain('api/history');
    expect(String(log.mock.calls[0][0])).toContain(`requestId=${body.requestId as string}`);
  });

  it('显式开发开关 EXPOSE_ERROR_DETAIL=1 时回显 detail', async () => {
    mutableEnv.NODE_ENV = 'development';
    process.env[EXPOSE_ERROR_DETAIL_ENV] = '1';
    serviceMocks.getRepoHistory.mockRejectedValueOnce(new Error('可公开调试细节'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await GET(makeRequest('?fullName=owner/repo'));
    const body = (await response.json()) as { detail?: string };

    expect(response.status).toBe(500);
    expect(body.detail).toBe('可公开调试细节');
  });
});
