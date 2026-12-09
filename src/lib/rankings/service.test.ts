import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RepoNotFoundError } from '../github/search';
import type { CachedResult, RepoRecord, TrendingEntry } from '../types';
import { daysAgo } from '../utils';
import {
  InvalidQueryError,
  SnapshotUnavailableError,
  fetchAndPersistSnapshot,
  getDashboardData,
  getRepoDetail,
  getRepoHistory,
  isSameOriginRequest,
} from './service';

/**
 * service 层单测。
 * 上游（Trending / Search）与数据库全部 mock，保证测试不发真实网络请求、
 * 不写入本地 data/pulse.db；重点验证参数校验、降级策略与快照并发合并。
 */

/** 数据库 mock：需要在 vi.mock 提升前定义，因此用 vi.hoisted 承载 */
const dbMocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  upsertRepos: vi.fn(),
  recordSnapshots: vi.fn(),
  getSnapshotAt: vi.fn(),
  getSnapshotHistory: vi.fn(),
  getSnapshotHistories: vi.fn(),
  getEarliestSnapshotDate: vi.fn(),
  getRankAt: vi.fn(),
  getRanksAt: vi.fn(),
  getRepo: vi.fn(),
  readHttpCache: vi.fn(),
  writeHttpCache: vi.fn(),
}));

/** 上游数据源 mock */
const upstreamMocks = vi.hoisted(() => ({
  fetchTrending: vi.fn(),
  searchRepos: vi.fn(),
  fetchRepoDetail: vi.fn(),
}));

vi.mock('../db', () => dbMocks);
vi.mock('../github/trending', () => ({ fetchTrending: upstreamMocks.fetchTrending }));
// 保留真实导出：RepoNotFoundError 需要真实类，instanceof 才能生效
vi.mock('../github/search', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../github/search')>();
  return {
    ...actual,
    searchRepos: upstreamMocks.searchRepos,
    fetchRepoDetail: upstreamMocks.fetchRepoDetail,
  };
});

/** 构造上游缓存结果包装 */
function cached<T>(value: T, stale = false): CachedResult<T> {
  return { value, stale, fetchedAt: '2025-01-01T00:00:00.000Z' };
}

/** 构造仓库记录 */
function makeRepo(overrides: Partial<RepoRecord> & { fullName: string }): RepoRecord {
  const [owner, name] = overrides.fullName.split('/');
  return {
    owner,
    name,
    description: null,
    language: 'TypeScript',
    stars: 1000,
    forks: 10,
    issues: 5,
    createdAt: null,
    pushedAt: null,
    license: 'MIT',
    topics: [],
    url: `https://github.com/${overrides.fullName}`,
    avatarUrl: '',
    ...overrides,
  };
}

/** 构造 Trending 条目（增量按名次递减，方便断言排序） */
function makeTrending(repo: RepoRecord, delta: number, rank: number): TrendingEntry {
  return { repo, delta, rank };
}

beforeEach(() => {
  vi.clearAllMocks();
  // 默认行为：无快照、无历史名次，避免每个用例重复设置
  dbMocks.getSnapshotHistory.mockReturnValue([]);
  dbMocks.getSnapshotHistories.mockResolvedValue(new Map());
  dbMocks.getEarliestSnapshotDate.mockReturnValue(null);
  dbMocks.getRankAt.mockReturnValue(null);
  dbMocks.getRanksAt.mockResolvedValue(new Map());
  dbMocks.getRepo.mockReturnValue(null);
  // 详情补全默认视为「上游查不到」：单个用例需要时自行改为成功返回
  upstreamMocks.fetchRepoDetail.mockRejectedValue(new RepoNotFoundError('test/repo'));
});

describe('getDashboardData 参数校验', () => {
  it('非法 window 抛出 InvalidQueryError，而不是静默回退默认值', async () => {
    await expect(getDashboardData({ window: 'yearly' as never })).rejects.toBeInstanceOf(
      InvalidQueryError,
    );
    // 参数非法时不应浪费上游配额
    expect(upstreamMocks.fetchTrending).not.toHaveBeenCalled();
    expect(upstreamMocks.searchRepos).not.toHaveBeenCalled();
  });

  it('非法 dimension 抛出 InvalidQueryError', async () => {
    await expect(getDashboardData({ dimension: 'unknown' as never })).rejects.toBeInstanceOf(
      InvalidQueryError,
    );
  });

  it('未提供 window/dimension 时使用 weekly + star-delta 默认值', async () => {
    upstreamMocks.fetchTrending.mockResolvedValue(cached([]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    const data = await getDashboardData();

    expect(data.window).toBe('weekly');
    expect(data.dimension).toBe('star-delta');
    expect(data.limit).toBe(20);
    expect(data.windowLabel).toBe('本周新增');
  });

  it('limit 越界收敛到 [1, 50]，而不是报错', async () => {
    upstreamMocks.fetchTrending.mockResolvedValue(cached([]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    expect((await getDashboardData({ limit: 200 })).limit).toBe(50);
    expect((await getDashboardData({ limit: 0 })).limit).toBe(1);
    expect((await getDashboardData({ limit: Number.NaN })).limit).toBe(20);
  });
});

describe('getDashboardData 增量与降级', () => {
  it('无快照时使用 Trending 增量，并正确分页与统计来源', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha', stars: 500, language: 'Go' });
    const beta = makeRepo({ fullName: 'b/beta', stars: 900, language: 'Go' });
    upstreamMocks.fetchTrending.mockResolvedValue(
      cached([makeTrending(alpha, 30, 2), makeTrending(beta, 80, 1)]),
    );
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    const data = await getDashboardData({ window: 'weekly', limit: 1 });

    expect(data.items).toHaveLength(1);
    expect(data.items[0].fullName).toBe('b/beta');
    expect(data.items[0].delta).toBe(80);
    expect(data.items[0].deltaSource).toBe('trending');
    expect(data.items[0].trendRank).toBe(1);
    expect(data.total).toBe(2);
    expect(data.deltaSource).toBe('trending');
    expect(data.deltaSources).toEqual({ snapshot: 0, trending: 1, insufficient: 0 });
    expect(data.sources).toEqual({ trending: true, search: true, snapshots: 0 });
    // 无快照时覆盖天数为 0，前端据此提示历史不足
    expect(data.coverageDays).toBe(0);
  });

  it('快照覆盖窗口时优先使用快照差值，并计算 rankDelta', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha', stars: 500 });
    upstreamMocks.fetchTrending.mockResolvedValue(cached([makeTrending(alpha, 30, 2)]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));
    dbMocks.getSnapshotHistories.mockResolvedValue(
      new Map([
        [
          'a/alpha',
          [
            { date: daysAgo(6), stars: 400, forks: 0, issues: 0 },
            { date: daysAgo(0), stars: 500, forks: 0, issues: 0 },
          ],
        ],
      ]),
    );
    // 上一周期第 3 名 → 本次第 1 名，rankDelta = +2
    dbMocks.getRanksAt.mockResolvedValue(new Map([['a/alpha', 3]]));

    const data = await getDashboardData({ window: 'weekly' });

    expect(data.items[0]).toMatchObject({ delta: 100, deltaSource: 'snapshot', rankDelta: 2 });
    expect(data.sources.snapshots).toBe(2);
  });

  it('存在任意筛选条件时 rankDelta 必须为 null（筛选后下标与全局 ranks 表口径不可比，P1-6）', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha', stars: 500, language: 'Go' });
    upstreamMocks.fetchTrending.mockResolvedValue(cached([makeTrending(alpha, 30, 2)]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));
    dbMocks.getSnapshotHistories.mockResolvedValue(
      new Map([
        [
          'a/alpha',
          [
            { date: daysAgo(6), stars: 400, forks: 0, issues: 0 },
            { date: daysAgo(0), stars: 500, forks: 0, issues: 0 },
          ],
        ],
      ]),
    );
    // 即使历史名次存在，筛选后也不应该用它来计算 rankDelta
    dbMocks.getRanksAt.mockResolvedValue(new Map([['a/alpha', 3]]));

    const data = await getDashboardData({ window: 'weekly', language: 'Go' });

    expect(data.items[0].rankDelta).toBeNull();
    // 保险起见也验证 keyword/topic 筛选同样置 null
    const byKeyword = await getDashboardData({ window: 'weekly', keyword: 'alpha' });
    expect(byKeyword.items[0].rankDelta).toBeNull();
  });

  it('上游全部失败时返回空数据集而不是抛错，但要如实标记 degraded 并且不伪装 updatedAt（P1-5）', async () => {
    upstreamMocks.fetchTrending.mockRejectedValue(new Error('rate limited'));
    upstreamMocks.searchRepos.mockRejectedValue(new Error('network down'));

    const data = await getDashboardData({ window: 'monthly' });

    expect(data.items).toEqual([]);
    expect(data.total).toBe(0);
    expect(data.sources).toEqual({ trending: false, search: false, snapshots: 0 });
    // stale 只回答「是否在用旧缓存」，两条上游都失败且没有任何缓存时它本身应为 false
    expect(data.stale).toBe(false);
    // degraded 才是「完全没有可信数据」的信号，前端据此渲染错误态而不是「实时空数据」
    expect(data.degraded).toBe(true);
    // 没有任何一次成功抓取，不能伪装成当前时间
    expect(data.updatedAt).toBe('');
  });

  it('只有一条上游失败时不算 degraded，仍按现有策略降级展示另一条数据', async () => {
    upstreamMocks.fetchTrending.mockRejectedValue(new Error('rate limited'));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    const data = await getDashboardData({ window: 'monthly' });

    expect(data.degraded).toBe(false);
    expect(data.sources).toEqual({ trending: false, search: true, snapshots: 0 });
  });

  it('任一上游使用过期缓存时整体标记 stale', async () => {
    upstreamMocks.fetchTrending.mockResolvedValue(cached([], true));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    expect((await getDashboardData({ window: 'daily' })).stale).toBe(true);
  });

  it('all 窗口不请求 Trending，全部条目为累计 star 口径', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha', stars: 5000 });
    upstreamMocks.searchRepos.mockResolvedValue(cached([alpha]));

    const data = await getDashboardData({ window: 'all' });

    expect(upstreamMocks.fetchTrending).not.toHaveBeenCalled();
    expect(data.items[0]).toMatchObject({ delta: null, deltaSource: 'insufficient' });
    // all 窗口没有「新建仓库」语义
    expect(data.newRepos).toEqual([]);
  });

  it('筛选无结果时返回空数组且 total 为 0', async () => {
    upstreamMocks.fetchTrending.mockResolvedValue(
      cached([makeTrending(makeRepo({ fullName: 'a/alpha', language: 'Go' }), 10, 1)]),
    );
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    const data = await getDashboardData({ window: 'weekly', language: 'Rust' });

    expect(data.items).toEqual([]);
    expect(data.total).toBe(0);
    expect(data.totals.repos).toBe(0);
  });

  it('new-repos 维度只保留窗口内创建的仓库并按 star 降序', async () => {
    const fresh = makeRepo({ fullName: 'a/fresh', stars: 100, createdAt: `${daysAgo(1)}T10:00:00Z` });
    const older = makeRepo({ fullName: 'b/older', stars: 900, createdAt: `${daysAgo(30)}T10:00:00Z` });
    upstreamMocks.fetchTrending.mockResolvedValue(cached([]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([older, fresh]));

    const data = await getDashboardData({ dimension: 'new-repos', window: 'weekly' });

    expect(data.items.map((item) => item.fullName)).toEqual(['a/fresh']);
    expect(data.totals.newRepos).toBe(1);
  });

  it('new-repos 维度的聚合只统计窗口内新建仓库，与榜单同源', async () => {
    // 老仓库语言是 Go、新仓库是 Rust：环形图必须只说 Rust，
    // 否则图表统计的仓库在表格里根本看不到。
    const fresh = makeRepo({
      fullName: 'a/fresh',
      stars: 100,
      language: 'Rust',
      createdAt: `${daysAgo(1)}T10:00:00Z`,
    });
    const older = makeRepo({
      fullName: 'b/older',
      stars: 900,
      language: 'Go',
      createdAt: `${daysAgo(30)}T10:00:00Z`,
    });
    upstreamMocks.fetchTrending.mockResolvedValue(cached([]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([older, fresh]));

    const data = await getDashboardData({ dimension: 'new-repos', window: 'weekly' });

    expect(data.languages.map((item) => item.language)).toEqual(['Rust']);
    expect(data.languages.reduce((sum, item) => sum + item.count, 0)).toBe(1);
  });
});

describe('仓库详情与历史', () => {
  it('本地无记录且上游失败时返回 null（由 API 层转 404）', async () => {
    upstreamMocks.searchRepos.mockRejectedValue(new Error('offline'));

    await expect(getRepoDetail('a/alpha')).resolves.toBeNull();
  });

  it('Trending 占位记录（createdAt 为空）会触发详情补全并回写数据库', async () => {
    const placeholder = makeRepo({ fullName: 'a/alpha', stars: 1000 });
    const enriched = makeRepo({
      fullName: 'a/alpha',
      stars: 1000,
      createdAt: '2024-05-01T00:00:00Z',
      pushedAt: '2026-12-07T00:00:00Z',
    });
    // 第一次读到占位记录，补全写库后第二次读到完整记录
    dbMocks.getRepo.mockReturnValueOnce(placeholder).mockReturnValue(enriched);
    upstreamMocks.fetchRepoDetail.mockResolvedValue(cached(enriched));

    const detail = await getRepoDetail('a/alpha');

    expect(upstreamMocks.fetchRepoDetail).toHaveBeenCalledWith('a/alpha');
    expect(dbMocks.upsertRepos).toHaveBeenCalledWith([enriched]);
    expect(detail?.repo).toEqual(enriched);
  });

  it('记录已完整（createdAt/pushedAt 齐全）时不再请求上游详情', async () => {
    dbMocks.getRepo.mockReturnValue(
      makeRepo({ fullName: 'a/alpha', createdAt: '2024-05-01T00:00:00Z', pushedAt: '2026-12-07T00:00:00Z' }),
    );

    await getRepoDetail('a/alpha');

    expect(upstreamMocks.fetchRepoDetail).not.toHaveBeenCalled();
  });

  it('详情补全 404 但库里已有占位记录时，仍返回该记录而不是 404', async () => {
    const placeholder = makeRepo({ fullName: 'a/alpha', stars: 42 });
    dbMocks.getRepo.mockReturnValue(placeholder);

    const detail = await getRepoDetail('a/alpha');

    expect(detail?.repo.fullName).toBe('a/alpha');
    expect(detail?.repo.stars).toBe(42);
  });

  it('无快照时详情的历史序列为空数组，增量标记不足', async () => {
    dbMocks.getRepo.mockReturnValue(makeRepo({ fullName: 'a/alpha' }));

    const detail = await getRepoDetail('a/alpha', 'weekly');

    expect(detail?.history).toEqual([]);
    expect(detail?.delta).toBeNull();
    expect(detail?.deltaSource).toBe('insufficient');
  });

  it('详情接口对非法 window 抛出 InvalidQueryError', async () => {
    await expect(getRepoDetail('a/alpha', 'yearly')).rejects.toBeInstanceOf(InvalidQueryError);
  });

  it('getRepoHistory 直接透传数据库结果，无快照返回空数组', async () => {
    await expect(getRepoHistory('a/alpha', 14)).resolves.toEqual([]);
    expect(dbMocks.getSnapshotHistory).toHaveBeenCalledWith('a/alpha', 14);
  });
});

describe('fetchAndPersistSnapshot 快照写入', () => {
  it('按增量排序写入 snapshots，并回写 repos 基础信息', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha', stars: 500 });
    const beta = makeRepo({ fullName: 'b/beta', stars: 900 });
    upstreamMocks.fetchTrending.mockResolvedValue(
      cached([makeTrending(alpha, 10, 2), makeTrending(beta, 90, 1)]),
    );
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    const result = await fetchAndPersistSnapshot('weekly');

    expect(result).toMatchObject({ window: 'weekly', repos: 2, snapshots: 2 });
    // 两个仓库都只来自 Trending（Search 未命中），必须走 partial=true 写入路径，
    // 否则会用 Trending 的占位值（createdAt=null/topics=[]/issues=0）覆盖已有真实数据（P0-1）
    expect(dbMocks.upsertRepos).toHaveBeenCalledTimes(1);
    expect(dbMocks.upsertRepos).toHaveBeenCalledWith(expect.any(Array), { partial: true });
    expect(dbMocks.recordSnapshots).toHaveBeenCalledTimes(1);

    const [date, window, entries] = dbMocks.recordSnapshots.mock.calls[0];
    expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(window).toBe('weekly');
    expect(entries.map((entry: { fullName: string; rank: number }) => entry)).toEqual([
      { fullName: 'b/beta', stars: 900, forks: 10, issues: 5, rank: 1 },
      { fullName: 'a/alpha', stars: 500, forks: 10, issues: 5, rank: 2 },
    ]);
  });

  it('Trending 与 Search 都命中的仓库使用 Search 的完整数据，走全量写入而非 partial', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha', stars: 500, createdAt: '2020-01-01T00:00:00Z' });
    upstreamMocks.fetchTrending.mockResolvedValue(cached([makeTrending(alpha, 10, 1)]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([alpha]));

    await fetchAndPersistSnapshot('weekly');

    // 全部仓库都被 Search 结果合并过（非 trending-only），应当走默认的全量 upsert（无 options）
    expect(dbMocks.upsertRepos).toHaveBeenCalledTimes(1);
    expect(dbMocks.upsertRepos).toHaveBeenCalledWith(expect.any(Array));
  });

  it('并发触发只执行一次抓取（进程内防重入）', async () => {
    upstreamMocks.fetchTrending.mockResolvedValue(cached([]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    const [first, second] = await Promise.all([
      fetchAndPersistSnapshot('weekly'),
      fetchAndPersistSnapshot('weekly'),
    ]);

    expect(upstreamMocks.fetchTrending).toHaveBeenCalledTimes(1);
    expect(first).toBe(second);
  });

  it('任务结束后释放锁，可以再次执行覆盖当天数据', async () => {
    upstreamMocks.fetchTrending.mockResolvedValue(cached([]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    await fetchAndPersistSnapshot('weekly');
    await fetchAndPersistSnapshot('weekly');

    expect(upstreamMocks.fetchTrending).toHaveBeenCalledTimes(2);
  });

  it('非法窗口直接拒绝，不产生任何写入', async () => {
    await expect(fetchAndPersistSnapshot('yearly' as never)).rejects.toBeInstanceOf(
      InvalidQueryError,
    );
    expect(dbMocks.recordSnapshots).not.toHaveBeenCalled();
  });

  it('不同 window 并发触发时互不复用彼此的 Promise，各自的结果 window 与入参一致（P1-3）', async () => {
    upstreamMocks.fetchTrending.mockResolvedValue(cached([]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    const [weekly, monthly] = await Promise.all([
      fetchAndPersistSnapshot('weekly'),
      fetchAndPersistSnapshot('monthly'),
    ]);

    expect(weekly.window).toBe('weekly');
    expect(monthly.window).toBe('monthly');
    // 两个 window 应该各自触发一次抓取，而不是 monthly 复用了 weekly 的 Promise
    expect(upstreamMocks.fetchTrending).toHaveBeenCalledTimes(2);
    expect(dbMocks.recordSnapshots).toHaveBeenCalledTimes(2);
    const windowsRecorded = dbMocks.recordSnapshots.mock.calls.map((call) => call[1]);
    expect(windowsRecorded.sort()).toEqual(['monthly', 'weekly']);
  });

  it('两条上游全部失败时抛出 SnapshotUnavailableError 而不是伪装成功（P1-4）', async () => {
    upstreamMocks.fetchTrending.mockRejectedValue(new Error('rate limited'));
    upstreamMocks.searchRepos.mockRejectedValue(new Error('network down'));

    const error = await fetchAndPersistSnapshot('daily').catch((e) => e);

    expect(error).toBeInstanceOf(SnapshotUnavailableError);
    expect((error as SnapshotUnavailableError).window).toBe('daily');
    expect((error as SnapshotUnavailableError).sources).toEqual({ trending: false, search: false });
    // 全失败时不应该写入任何 repos/snapshots，避免「0 条仓库」的假成功被当天记录
    expect(dbMocks.upsertRepos).not.toHaveBeenCalled();
    expect(dbMocks.recordSnapshots).not.toHaveBeenCalled();
  });

  it('只有一条上游失败时仍按现有策略降级完成快照，不抛错', async () => {
    upstreamMocks.fetchTrending.mockRejectedValue(new Error('rate limited'));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    const result = await fetchAndPersistSnapshot('daily');

    expect(result.sources).toEqual({ trending: false, search: true });
  });
});

describe('isSameOriginRequest 同源校验 (P2-12)', () => {
  it('没有 Origin 头时放行（curl/cron/服务端脚本等非浏览器调用）', () => {
    const headers = new Headers({ host: 'example.com' });
    expect(isSameOriginRequest(headers)).toBe(true);
  });

  it('Origin host 与请求 host 一致时放行', () => {
    const headers = new Headers({ origin: 'https://example.com', host: 'example.com' });
    expect(isSameOriginRequest(headers)).toBe(true);
  });

  it('Origin host 与请求 host 不一致时拒绝', () => {
    const headers = new Headers({ origin: 'https://evil.com', host: 'example.com' });
    expect(isSameOriginRequest(headers)).toBe(false);
  });

  it('Origin 非法 URL 时保守拒绝', () => {
    const headers = new Headers({ origin: 'not-a-url', host: 'example.com' });
    expect(isSameOriginRequest(headers)).toBe(false);
  });

  it('带 Origin 但缺少 host 头时拒绝（异常请求，保守处理）', () => {
    const headers = new Headers({ origin: 'https://example.com' });
    expect(isSameOriginRequest(headers)).toBe(false);
  });
});
