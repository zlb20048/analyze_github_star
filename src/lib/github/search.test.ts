import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepoRecord } from '../types';
import { InvalidRepoFullNameError } from '../repo-name';
import {
  RepoNotFoundError,
  TopStarsFetchError,
  fetchRepoDetail,
  fetchTopStarsRepos,
} from './search';

/**
 * 追踪池抓取（fetchTopStarsRepos）单测。
 *
 * 这里 mock 掉缓存与 HTTP 客户端，只验证分页策略与降级行为：
 * 匿名限流下的页数收敛、单页失败保留已取结果、全失败抛可识别错误、跨页去重。
 * 真实 Search API 的字段映射由 `mapSearchItem` 承担，不在这里重复验证。
 */

const cacheMocks = vi.hoisted(() => ({ withCache: vi.fn() }));
const clientMocks = vi.hoisted(() => ({ ghJson: vi.fn(), ghJsonOrNull: vi.fn() }));

vi.mock('../cache', () => ({ withCache: cacheMocks.withCache }));
vi.mock('./client', () => ({
  ghJson: clientMocks.ghJson,
  ghJsonOrNull: clientMocks.ghJsonOrNull,
}));

/** 测试期间保持环境变量可恢复，避免影响同进程其他测试文件 */
const originalToken = process.env.GITHUB_TOKEN;

/** 构造一条 Search API 条目；id 用来生成唯一全名与 star 数 */
function makeItem(id: string, stars = 10_000) {
  return {
    full_name: `top/${id}`,
    name: id,
    owner: { login: 'top', avatar_url: `https://github.com/top.png?size=64` },
    description: null,
    language: 'TypeScript',
    stargazers_count: stars,
    forks_count: 1,
    open_issues_count: 2,
    created_at: '2020-01-01T00:00:00Z',
    pushed_at: '2025-01-01T00:00:00Z',
    license: { spdx_id: 'MIT' },
    topics: ['stars'],
    html_url: `https://github.com/top/${id}`,
  };
}

/** 从请求 URL 中解析 page 参数，便于按页定制返回值 */
function pageOf(url: string): number {
  return Number(new URL(url).searchParams.get('page') ?? '1');
}

beforeEach(() => {
  vi.clearAllMocks();
  // 默认匿名环境：让「无 Token 收敛到 3 页」成为确定行为
  delete process.env.GITHUB_TOKEN;
  // withCache 直接执行 loader，并包装成 CachedResult 的最小形状
  cacheMocks.withCache.mockImplementation(
    async (_key: string, _ttl: number, loader: () => Promise<unknown>) => ({
      value: await loader(),
      stale: false,
      fetchedAt: '2025-01-01T00:00:00.000Z',
    }),
  );
});

afterEach(() => {
  if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = originalToken;
  vi.restoreAllMocks();
});

afterAll(() => {
  if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = originalToken;
});

describe('fetchTopStarsRepos 分页策略', () => {
  it('无 GITHUB_TOKEN 时把 10 页收敛到 3 页，并只请求 3 次', async () => {
    clientMocks.ghJson.mockImplementation(async (url: string) => ({
      total_count: 300,
      items: [makeItem(`r${pageOf(url)}`)],
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await fetchTopStarsRepos(10);

    expect(clientMocks.ghJson).toHaveBeenCalledTimes(3);
    expect(result.pages).toBe(3);
    expect(result.repos.map((repo) => repo.fullName)).toEqual(['top/r1', 'top/r2', 'top/r3']);
    // 至少提示一次「未配置令牌」，而不是静默降低覆盖率
    expect(warn.mock.calls.some((call) => String(call[0]).includes('GITHUB_TOKEN'))).toBe(true);
  });

  it('有 GITHUB_TOKEN 时最多取 10 页，且请求参数符合 Search 上限', async () => {
    process.env.GITHUB_TOKEN = 'test-token';
    clientMocks.ghJson.mockImplementation(async (url: string) => ({
      total_count: 1000,
      items: [makeItem(`t${pageOf(url)}`)],
    }));

    const result = await fetchTopStarsRepos(20);

    expect(clientMocks.ghJson).toHaveBeenCalledTimes(10);
    expect(result.pages).toBe(10);
    expect(result.repos).toHaveLength(10);
    const first = new URL(clientMocks.ghJson.mock.calls[0][0]);
    expect(first.searchParams.get('q')).toBe('stars:>5000');
    expect(first.searchParams.get('sort')).toBe('stars');
    expect(first.searchParams.get('order')).toBe('desc');
    expect(first.searchParams.get('per_page')).toBe('100');
    expect(first.searchParams.get('page')).toBe('1');
  });

  it('页数参数越界/非法时收敛到至少 1 页', async () => {
    clientMocks.ghJson.mockResolvedValue({ total_count: 0, items: [makeItem('one')] });

    await fetchTopStarsRepos(0);
    expect(clientMocks.ghJson).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    await fetchTopStarsRepos(Number.NaN);
    expect(clientMocks.ghJson).toHaveBeenCalledTimes(1);
  });

  it('空页视为结果末尾，停止继续翻页', async () => {
    clientMocks.ghJson
      .mockResolvedValueOnce({ total_count: 1, items: [makeItem('only')] })
      .mockResolvedValueOnce({ total_count: 1, items: [] });
    process.env.GITHUB_TOKEN = 'test-token';

    const result = await fetchTopStarsRepos(10);

    expect(clientMocks.ghJson).toHaveBeenCalledTimes(2);
    expect(result.pages).toBe(2);
    expect(result.repos.map((repo) => repo.fullName)).toEqual(['top/only']);
  });
});

describe('fetchTopStarsRepos 失败降级', () => {
  it('单页失败时保留已取到的仓库并停止翻页，不抛出', async () => {
    clientMocks.ghJson.mockImplementation(async (url: string) => {
      const page = pageOf(url);
      if (page === 2) throw new Error('rate limited');
      return { total_count: 300, items: [makeItem('a'), makeItem('b')] };
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await fetchTopStarsRepos(10);

    // 第 2 页失败后立即停止，不会继续请求第 3 页
    expect(clientMocks.ghJson).toHaveBeenCalledTimes(2);
    expect(result.pages).toBe(1);
    expect(result.repos).toHaveLength(2);
    expect(warn).toHaveBeenCalled();
  });

  it('所有页都失败时抛出可识别的 TopStarsFetchError，带上尝试页数', async () => {
    clientMocks.ghJson.mockRejectedValue(new Error('network down'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const error = await fetchTopStarsRepos(10).catch((cause) => cause);

    expect(error).toBeInstanceOf(TopStarsFetchError);
    expect((error as TopStarsFetchError).name).toBe('TopStarsFetchError');
    // 无 Token 时只尝试 3 页，错误里的页数也应是 3
    expect((error as TopStarsFetchError).pagesRequested).toBe(3);
  });

  it('跨页重复的仓库按 fullName 去重，不改变实际页数', async () => {
    clientMocks.ghJson.mockImplementation(async (url: string) => ({
      total_count: 3,
      items: pageOf(url) === 1 ? [makeItem('dup')] : [makeItem('dup'), makeItem('unique')],
    }));

    const result = await fetchTopStarsRepos(2);

    expect(result.repos.map((repo) => repo.fullName)).toEqual(['top/dup', 'top/unique']);
    expect(new Set(result.repos.map((repo: RepoRecord) => repo.fullName)).size).toBe(2);
  });
});


describe('fetchRepoDetail 路径校验与上游构造（P2-2）', () => {
  it('合法全名按 owner/name 构造上游 URL，并复用 Search 条目映射', async () => {
    clientMocks.ghJsonOrNull.mockResolvedValue(makeItem('detail'));

    const result = await fetchRepoDetail('Owner/Repo.Name');

    expect(cacheMocks.withCache).toHaveBeenCalledTimes(1);
    expect(cacheMocks.withCache.mock.calls[0][0]).toBe('repo:owner/repo.name:v1');
    expect(clientMocks.ghJsonOrNull).toHaveBeenCalledTimes(1);
    expect(clientMocks.ghJsonOrNull).toHaveBeenCalledWith(
      'https://api.github.com/repos/Owner/Repo.Name',
    );
    expect(result.value.fullName).toBe('top/detail');
    expect(result.value.language).toBe('TypeScript');
  });

  it('点开头仓库名（如 github/.github）可正常构造上游 URL', async () => {
    clientMocks.ghJsonOrNull.mockResolvedValue(makeItem('dotgithub'));

    await fetchRepoDetail('github/.github');

    expect(clientMocks.ghJsonOrNull).toHaveBeenCalledWith(
      'https://api.github.com/repos/github/.github',
    );
  });

  it('非法全名（点段/多段/超长/owner 规则/特殊字符）在触达缓存与上游前抛出专用错误', async () => {
    const invalidNames = [
      '../repo',
      'owner/..',
      'owner/.',
      'a/b/c',
      'owner/repo?foo=bar',
      'owner/repo%2f',
      '-owner/repo',
      'owner_/repo',
      `${'a'.repeat(40)}/repo`,
      `owner/${'b'.repeat(101)}`,
    ];
    for (const fullName of invalidNames) {
      await expect(fetchRepoDetail(fullName), fullName).rejects.toBeInstanceOf(
        InvalidRepoFullNameError,
      );
    }
    expect(cacheMocks.withCache).not.toHaveBeenCalled();
    expect(clientMocks.ghJsonOrNull).not.toHaveBeenCalled();
  });

  it('上游返回 null（404）时抛出 RepoNotFoundError，便于调用方区分业务不存在', async () => {
    clientMocks.ghJsonOrNull.mockResolvedValue(null);

    await expect(fetchRepoDetail('owner/missing')).rejects.toBeInstanceOf(RepoNotFoundError);
  });
});
