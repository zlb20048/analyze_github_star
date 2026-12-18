import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RepoNotFoundError } from '../github/search';
import type { CachedResult, RepoRecord, TrendingEntry } from '../types';
import { daysAgo } from '../utils';
import {
  HistoricalAllWindowUnsupportedError,
  InvalidQueryError,
  SnapshotDateNotFoundError,
  SnapshotUnavailableError,
  enrichMissingMetadata,
  fetchAndPersistSnapshot,
  getDashboardData,
  getHistoricalDashboardData,
  getRepoDetail,
  getRepoHistory,
  getSecurityWarnings,
  isSameOriginRequest,
  isSnapshotAuthorized,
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
  getLatestDeltaRanks: vi.fn(),
  getRankAt: vi.fn(),
  getRanksAt: vi.fn(),
  getRankedSnapshotForDate: vi.fn(),
  getRepos: vi.fn(),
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

/** 追踪池编排 mock：服务层只关心「是否调用、结果是否透出」 */
const universeMocks = vi.hoisted(() => ({ refreshUniverse: vi.fn() }));

vi.mock('../db', () => dbMocks);
// 只替换 refreshUniverse，常量保留真实值（service 用它限制合并条数）
vi.mock('./universe', () => ({ UNIVERSE_TOP_N: 200, refreshUniverse: universeMocks.refreshUniverse }));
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
  dbMocks.getLatestDeltaRanks.mockResolvedValue({ date: null, rows: [] });
  dbMocks.getRankAt.mockReturnValue(null);
  dbMocks.getRanksAt.mockResolvedValue(new Map());
  dbMocks.getRankedSnapshotForDate.mockResolvedValue([]);
  dbMocks.getRepos.mockResolvedValue([]);
  dbMocks.getRepo.mockReturnValue(null);
  // 详情补全默认视为「上游查不到」：单个用例需要时自行改为成功返回
  upstreamMocks.fetchRepoDetail.mockRejectedValue(new RepoNotFoundError('test/repo'));
  // 追踪池默认成功但不返回任何条目；需要断言的用例自行覆盖
  universeMocks.refreshUniverse.mockResolvedValue({
    ok: true,
    requested: 3,
    fetched: 0,
    pages: 0,
    deltaRanks: 0,
  });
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

  it('筛选参数超长或包含非法字符时抛出 InvalidQueryError，且不触发任何上游请求（P1-6c）', async () => {
    await expect(getDashboardData({ language: 'Go'.repeat(40) })).rejects.toBeInstanceOf(
      InvalidQueryError,
    );
    await expect(getDashboardData({ topic: 'bad topic' })).rejects.toBeInstanceOf(
      InvalidQueryError,
    );
    await expect(getDashboardData({ keyword: 'hello;drop' })).rejects.toBeInstanceOf(
      InvalidQueryError,
    );
    await expect(getDashboardData({ language: 'Go<script>' })).rejects.toBeInstanceOf(
      InvalidQueryError,
    );
    expect(upstreamMocks.fetchTrending).not.toHaveBeenCalled();
    expect(upstreamMocks.searchRepos).not.toHaveBeenCalled();
  });

  it('历史查询同样拒绝非法筛选参数，且不读取快照数据', async () => {
    await expect(
      getHistoricalDashboardData({ date: '2026-01-02', keyword: 'x'.repeat(65) }),
    ).rejects.toBeInstanceOf(InvalidQueryError);
    expect(dbMocks.getRankedSnapshotForDate).not.toHaveBeenCalled();
  });

  it('合法的特殊语言、topic 与 keyword 能通过校验', async () => {
    upstreamMocks.fetchTrending.mockResolvedValue(cached([]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    await expect(getDashboardData({ language: 'C++' })).resolves.toBeDefined();
    await expect(getDashboardData({ language: 'Jupyter Notebook' })).resolves.toBeDefined();
    await expect(getDashboardData({ topic: 'machine-learning' })).resolves.toBeDefined();
    await expect(getDashboardData({ keyword: 'next.js' })).resolves.toBeDefined();
  });

  it('筛选参数长度边界：去除首尾空白后 64 字符通过、65 字符拒绝（P1-6c）', async () => {
    upstreamMocks.fetchTrending.mockResolvedValue(cached([]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    // 64 个字符恰好达到上限，前后空白不计入长度
    await expect(
      getDashboardData({ language: ` ${'a'.repeat(64)} ` }),
    ).resolves.toBeDefined();
    await expect(getDashboardData({ language: 'a'.repeat(65) })).rejects.toBeInstanceOf(
      InvalidQueryError,
    );
    await expect(getDashboardData({ topic: 'a'.repeat(65) })).rejects.toBeInstanceOf(
      InvalidQueryError,
    );
    await expect(getDashboardData({ keyword: 'a'.repeat(65) })).rejects.toBeInstanceOf(
      InvalidQueryError,
    );
  });

  it('筛选参数字符集边界：允许语言特殊符号与 keyword 路径符号，拒绝 topic 前导连字符等', async () => {
    upstreamMocks.fetchTrending.mockResolvedValue(cached([]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    await expect(getDashboardData({ language: 'Objective-C' })).resolves.toBeDefined();
    await expect(getDashboardData({ language: 'C#' })).resolves.toBeDefined();
    await expect(getDashboardData({ language: 'Café' })).resolves.toBeDefined();
    await expect(
      getDashboardData({ keyword: 'org/repo.name+1 #tag @user' }),
    ).resolves.toBeDefined();
    await expect(getDashboardData({ topic: 'Rust2024' })).resolves.toBeDefined();

    await expect(getDashboardData({ topic: '-leading-dash' })).rejects.toBeInstanceOf(
      InvalidQueryError,
    );
    await expect(getDashboardData({ keyword: 'bad"quote' })).rejects.toBeInstanceOf(
      InvalidQueryError,
    );
    await expect(getDashboardData({ language: 'Go/TS' })).rejects.toBeInstanceOf(
      InvalidQueryError,
    );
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
    expect(data.rankDeltaAvailable).toBe(true);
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
    expect(data.rankDeltaAvailable).toBe(false);
    // 保险起见也验证 keyword/topic 筛选同样置 null 且声明不适用
    const byKeyword = await getDashboardData({ window: 'weekly', keyword: 'alpha' });
    expect(byKeyword.items[0].rankDelta).toBeNull();
    expect(byKeyword.rankDeltaAvailable).toBe(false);
  });

  it('历史快照视图的 rankDeltaAvailable 恒为 false', async () => {
    dbMocks.getRankedSnapshotForDate.mockResolvedValue([
      { fullName: 'a/alpha', rank: 1, stars: 500, forks: 5, issues: 1 },
    ]);
    dbMocks.getRepos.mockResolvedValue([makeRepo({ fullName: 'a/alpha' })]);

    const data = await getHistoricalDashboardData({ date: '2026-01-02' });

    expect(data.rankDeltaAvailable).toBe(false);
    expect(data.items[0].rankDelta).toBeNull();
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

describe('isSnapshotAuthorized 快照写入鉴权', () => {
  // 保存/恢复真实环境变量，避免测试污染同进程内的其他用例
  const originalToken = process.env.SNAPSHOT_TOKEN;

  beforeEach(() => {
    delete process.env.SNAPSHOT_TOKEN;
  });

  afterEach(() => {
    if (originalToken === undefined) {
      delete process.env.SNAPSHOT_TOKEN;
    } else {
      process.env.SNAPSHOT_TOKEN = originalToken;
    }
  });

  it('未配置 SNAPSHOT_TOKEN 时放行并返回 missing-config', () => {
    expect(isSnapshotAuthorized(new Headers())).toEqual({ ok: true, reason: 'missing-config' });
  });

  it('Authorization: Bearer 携带正确令牌时通过', () => {
    process.env.SNAPSHOT_TOKEN = 'secret-token';
    const result = isSnapshotAuthorized(new Headers({ authorization: 'Bearer secret-token' }));
    expect(result).toEqual({ ok: true, reason: 'ok' });
  });

  it('x-snapshot-token 携带正确令牌时通过', () => {
    process.env.SNAPSHOT_TOKEN = 'secret-token';
    const result = isSnapshotAuthorized(new Headers({ 'x-snapshot-token': 'secret-token' }));
    expect(result).toEqual({ ok: true, reason: 'ok' });
  });

  it('配置了令牌但请求未携带时返回 missing-token', () => {
    process.env.SNAPSHOT_TOKEN = 'secret-token';
    expect(isSnapshotAuthorized(new Headers())).toEqual({ ok: false, reason: 'missing-token' });
  });

  it('令牌错误时返回 invalid-token，且结果中不含令牌本身', () => {
    process.env.SNAPSHOT_TOKEN = 'secret-token';
    const result = isSnapshotAuthorized(new Headers({ authorization: 'Bearer wrong-token' }));
    expect(result).toEqual({ ok: false, reason: 'invalid-token' });
    expect(JSON.stringify(result)).not.toContain('secret-token');
    expect(JSON.stringify(result)).not.toContain('wrong-token');
  });

  it('两种头同时存在时优先使用 Authorization', () => {
    process.env.SNAPSHOT_TOKEN = 'secret-token';
    // Authorization 错误 + x-snapshot-token 正确 → 仍应拒绝
    expect(
      isSnapshotAuthorized(
        new Headers({ authorization: 'Bearer wrong-token', 'x-snapshot-token': 'secret-token' }),
      ),
    ).toEqual({ ok: false, reason: 'invalid-token' });
    // Authorization 正确 + x-snapshot-token 错误 → 应放行
    expect(
      isSnapshotAuthorized(
        new Headers({ authorization: 'Bearer secret-token', 'x-snapshot-token': 'wrong-token' }),
      ),
    ).toEqual({ ok: true, reason: 'ok' });
  });

  it('生产环境且非本地 Host 未配置令牌时失败关闭（P1-5）', () => {
    const headers = new Headers({ host: 'github-pulse.example.workers.dev' });
    expect(
      isSnapshotAuthorized(headers, { env: { NEXTJS_ENV: 'production' } }),
    ).toEqual({ ok: false, reason: 'missing-config-production' });
    // 缺失 Host 时保守地视为非本地，同样失败关闭
    expect(
      isSnapshotAuthorized(new Headers(), { env: { NEXTJS_ENV: 'production' } }),
    ).toEqual({ ok: false, reason: 'missing-config-production' });
  });

  it('生产环境但 Host 为本地地址时仍放行（本地预览/开发）', () => {
    const env = { NEXTJS_ENV: 'production' };
    expect(isSnapshotAuthorized(new Headers({ host: 'localhost:3000' }), { env })).toEqual({
      ok: true,
      reason: 'missing-config',
    });
    expect(isSnapshotAuthorized(new Headers({ host: '127.0.0.1:3000' }), { env })).toEqual({
      ok: true,
      reason: 'missing-config',
    });
    expect(isSnapshotAuthorized(new Headers({ host: '[::1]:3000' }), { env })).toEqual({
      ok: true,
      reason: 'missing-config',
    });
    expect(isSnapshotAuthorized(new Headers({ host: 'app.localhost:3000' }), { env })).toEqual({
      ok: true,
      reason: 'missing-config',
    });
    // Host 大小写与前后空白应归一化后再判断
    expect(isSnapshotAuthorized(new Headers({ host: ' LOCALHOST:3000 ' }), { env })).toEqual({
      ok: true,
      reason: 'missing-config',
    });
    expect(isSnapshotAuthorized(new Headers({ host: '[::1]' }), { env })).toEqual({
      ok: true,
      reason: 'missing-config',
    });
  });

  it('生产环境下伪造本地前缀或畸形 Host 时保守失败关闭（P1-5）', () => {
    const env = { NEXTJS_ENV: 'production' };
    const hosts = [
      'localhost.evil.com',
      '127.0.0.1.evil.com',
      'app.localhost.evil.com',
      'notlocalhost',
      ':3000',
      '   ',
      'pulse.example.com:443.evil',
      // 严格解析 Host（P1 遗留）：端口非法、IPv6 尾随垃圾、多段畸形都要拒绝
      '[::1]evil',
      '[::1evil',
      '[::1]:',
      '[::1]:0',
      'localhost:evil',
      'localhost:',
      'localhost:3000evil',
      'localhost:0',
      'localhost:70000',
      'localhost..evil',
      '-localhost',
      'localhost-',
      'user@localhost',
      'localhost/path',
      'localhost?x',
      '::1',
    ];
    for (const host of hosts) {
      expect(isSnapshotAuthorized(new Headers({ host }), { env })).toEqual({
        ok: false,
        reason: 'missing-config-production',
      });
    }
  });

  it('显式非生产运行时未配置令牌时放行，不受非本地 Host 影响', () => {
    for (const NODE_ENV of ['test', 'development']) {
      expect(
        isSnapshotAuthorized(new Headers({ host: 'example.com' }), {
          env: { NODE_ENV },
        }),
      ).toEqual({ ok: true, reason: 'missing-config' });
    }
  });

  it('NODE_ENV=production 或运行时标识全缺失时按生产处理（fail-closed）', () => {
    expect(
      isSnapshotAuthorized(new Headers({ host: 'pulse.example.com' }), {
        env: { NODE_ENV: 'production' },
      }),
    ).toEqual({ ok: false, reason: 'missing-config-production' });
    // 两者都未设置时无法确认是开发环境，按生产处理；本地 Host 仍放行
    expect(
      isSnapshotAuthorized(new Headers({ host: 'pulse.example.com' }), { env: {} }),
    ).toEqual({ ok: false, reason: 'missing-config-production' });
    expect(
      isSnapshotAuthorized(new Headers({ host: 'localhost:3000' }), { env: {} }),
    ).toEqual({ ok: true, reason: 'missing-config' });
  });

  it('运行时标识为空串或未知值时同样按生产 fail-closed（P2-18 收口）', () => {
    for (const env of [
      { NEXTJS_ENV: '', NODE_ENV: '' },
      { NEXTJS_ENV: '   ' },
      { NEXTJS_ENV: 'staging' },
      { NEXTJS_ENV: 'development', NODE_ENV: 'unknown' },
    ]) {
      expect(
        isSnapshotAuthorized(new Headers({ host: 'pulse.example.com' }), { env }),
        JSON.stringify(env),
      ).toEqual({ ok: false, reason: 'missing-config-production' });
    }
  });

  it('显式 ALLOW_INSECURE_SNAPSHOT=1 可在生产非本地 Host 下放行', () => {
    expect(
      isSnapshotAuthorized(new Headers({ host: 'pulse.example.com' }), {
        env: { NEXTJS_ENV: 'production', ALLOW_INSECURE_SNAPSHOT: '1' },
      }),
    ).toEqual({ ok: true, reason: 'missing-config' });
    // 只有严格等于 1 才生效，其它值不放开生产限制
    expect(
      isSnapshotAuthorized(new Headers({ host: 'pulse.example.com' }), {
        env: { NEXTJS_ENV: 'production', ALLOW_INSECURE_SNAPSHOT: 'true' },
      }),
    ).toEqual({ ok: false, reason: 'missing-config-production' });
    expect(
      isSnapshotAuthorized(new Headers({ host: 'pulse.example.com' }), {
        env: { NEXTJS_ENV: 'production', ALLOW_INSECURE_SNAPSHOT: '0' },
      }),
    ).toEqual({ ok: false, reason: 'missing-config-production' });
  });

  it('已配置令牌时生产请求仍走令牌校验，正确放行、错误拒绝', () => {
    const env = { NEXTJS_ENV: 'production', SNAPSHOT_TOKEN: 'secret-token' };
    const headers = new Headers({ host: 'pulse.example.com' });
    expect(isSnapshotAuthorized(headers, { env })).toEqual({
      ok: false,
      reason: 'missing-token',
    });
    expect(
      isSnapshotAuthorized(
        new Headers({ host: 'pulse.example.com', authorization: 'Bearer wrong' }),
        { env },
      ),
    ).toEqual({ ok: false, reason: 'invalid-token' });
    expect(
      isSnapshotAuthorized(
        new Headers({ host: 'pulse.example.com', authorization: 'Bearer secret-token' }),
        { env },
      ),
    ).toEqual({ ok: true, reason: 'ok' });
  });
});

describe('getSecurityWarnings 健康检查配置告警 (P1-5)', () => {
  it('未配置 SNAPSHOT_TOKEN 时返回可识别告警且不泄漏任何令牌值', () => {
    const warnings = getSecurityWarnings({});
    expect(warnings).toHaveLength(1);
    expect(warnings[0].code).toBe('SNAPSHOT_TOKEN_MISSING');
    expect(warnings[0].message).toContain('SNAPSHOT_TOKEN');
  });

  it('已配置 SNAPSHOT_TOKEN 时无告警，且输出不包含令牌值', () => {
    const token = 'super-secret-value';
    const warnings = getSecurityWarnings({ SNAPSHOT_TOKEN: token });
    expect(warnings).toEqual([]);
    expect(JSON.stringify(warnings)).not.toContain(token);
    expect(JSON.stringify(warnings)).not.toContain('super-secret-value');
  });
});

describe('enrichMissingMetadata 快照后元数据补全', () => {
  it('只补全缺少 createdAt/pushedAt 的仓库，并回写详情', async () => {
    const incomplete = makeRepo({ fullName: 'a/alpha' });
    const complete = makeRepo({
      fullName: 'b/beta',
      createdAt: '2020-01-01T00:00:00Z',
      pushedAt: '2024-01-01T00:00:00Z',
    });
    const detail = makeRepo({
      fullName: 'a/alpha',
      description: '补全后的描述',
      createdAt: '2020-01-01T00:00:00Z',
      pushedAt: '2024-01-01T00:00:00Z',
    });
    upstreamMocks.fetchRepoDetail.mockResolvedValue(cached(detail));

    const result = await enrichMissingMetadata([incomplete, complete]);

    expect(result).toEqual({
      attempted: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
      budgetExhausted: false,
    });
    expect(upstreamMocks.fetchRepoDetail).toHaveBeenCalledTimes(1);
    expect(upstreamMocks.fetchRepoDetail).toHaveBeenCalledWith('a/alpha');
    expect(dbMocks.upsertRepos).toHaveBeenCalledWith([detail]);
  });

  it('记录完整时不请求上游，attempted 为 0', async () => {
    const complete = makeRepo({
      fullName: 'a/alpha',
      createdAt: '2020-01-01T00:00:00Z',
      pushedAt: '2024-01-01T00:00:00Z',
    });

    const result = await enrichMissingMetadata([complete]);

    expect(result).toEqual({
      attempted: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      budgetExhausted: false,
    });
    expect(upstreamMocks.fetchRepoDetail).not.toHaveBeenCalled();
    expect(dbMocks.upsertRepos).not.toHaveBeenCalled();
  });

  it('超出 limit 时只处理前 N 条', async () => {
    const repos = Array.from({ length: 5 }, (_, index) =>
      makeRepo({ fullName: `o/repo-${index}` }),
    );
    upstreamMocks.fetchRepoDetail.mockImplementation(async (fullName: string) =>
      cached(makeRepo({ fullName, createdAt: '2020-01-01T00:00:00Z', pushedAt: '2024-01-01T00:00:00Z' })),
    );

    const result = await enrichMissingMetadata(repos, 2);

    expect(result).toEqual({
      attempted: 2,
      succeeded: 2,
      failed: 0,
      skipped: 3,
      budgetExhausted: false,
    });
    expect(upstreamMocks.fetchRepoDetail.mock.calls.map((call) => call[0])).toEqual([
      'o/repo-0',
      'o/repo-1',
    ]);
  });

  it('单条失败只计入 failed，不中断其余补全且不向上抛', async () => {
    const repos = [makeRepo({ fullName: 'a/alpha' }), makeRepo({ fullName: 'b/beta' })];
    upstreamMocks.fetchRepoDetail
      .mockRejectedValueOnce(new RepoNotFoundError('a/alpha'))
      .mockResolvedValueOnce(
        cached(
          makeRepo({
            fullName: 'b/beta',
            createdAt: '2020-01-01T00:00:00Z',
            pushedAt: '2024-01-01T00:00:00Z',
          }),
        ),
      );

    const result = await enrichMissingMetadata(repos);

    expect(result).toEqual({
      attempted: 2,
      succeeded: 1,
      failed: 1,
      skipped: 0,
      budgetExhausted: false,
    });
    expect(upstreamMocks.fetchRepoDetail).toHaveBeenCalledTimes(2);
  });

  it('runSnapshot 在 recordSnapshots 之后补全，补全失败仍返回成功且 enriched 如实计数', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha' });
    const beta = makeRepo({ fullName: 'b/beta' });
    upstreamMocks.fetchTrending.mockResolvedValue(
      cached([makeTrending(alpha, 10, 2), makeTrending(beta, 90, 1)]),
    );
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    const result = await fetchAndPersistSnapshot('weekly');

    expect(result.enriched).toEqual({
      attempted: 2,
      succeeded: 0,
      failed: 2,
      skipped: 0,
      budgetExhausted: false,
    });
    expect(dbMocks.recordSnapshots).toHaveBeenCalledTimes(1);
    // 顺序约束：快照数值必须先落库，补全只影响元数据
    const recordOrder = dbMocks.recordSnapshots.mock.invocationCallOrder[0];
    const firstDetailOrder = upstreamMocks.fetchRepoDetail.mock.invocationCallOrder[0];
    expect(recordOrder).toBeLessThan(firstDetailOrder);
  });

  it('默认单次上限为 10：候选更多时只发起 10 个请求，其余计入 skipped（P1-7）', async () => {
    const repos = Array.from({ length: 12 }, (_, index) =>
      makeRepo({ fullName: `o/repo-${index}` }),
    );
    upstreamMocks.fetchTrending.mockResolvedValue(
      cached(repos.map((repo, index) => makeTrending(repo, 100 - index, index + 1))),
    );
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));
    upstreamMocks.fetchRepoDetail.mockImplementation(async (fullName: string) =>
      cached(
        makeRepo({
          fullName,
          createdAt: '2020-01-01T00:00:00Z',
          pushedAt: '2024-01-01T00:00:00Z',
        }),
      ),
    );

    const result = await fetchAndPersistSnapshot('weekly');

    expect(upstreamMocks.fetchRepoDetail).toHaveBeenCalledTimes(10);
    expect(result.enriched).toEqual({
      attempted: 10,
      succeeded: 10,
      failed: 0,
      skipped: 2,
      budgetExhausted: false,
    });
    // 补全上限不改变快照成功语义
    expect(dbMocks.recordSnapshots).toHaveBeenCalledTimes(1);
  });

  it('并发上限生效，且部分失败/超时不会让快照失败（P1-7）', async () => {
    const repos = Array.from({ length: 4 }, (_, index) =>
      makeRepo({ fullName: `c/repo-${index}` }),
    );
    let active = 0;
    let maxActive = 0;
    upstreamMocks.fetchTrending.mockResolvedValue(
      cached(repos.map((repo, index) => makeTrending(repo, 80 - index, index + 1))),
    );
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));
    upstreamMocks.fetchRepoDetail.mockImplementation(async (fullName: string) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      if (fullName === 'c/repo-0') throw new Error('upstream timeout');
      return cached(
        makeRepo({
          fullName,
          createdAt: '2020-01-01T00:00:00Z',
          pushedAt: '2024-01-01T00:00:00Z',
        }),
      );
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await fetchAndPersistSnapshot('weekly');
    warn.mockRestore();

    expect(maxActive).toBeLessThanOrEqual(3);
    expect(result.enriched).toEqual({
      attempted: 4,
      succeeded: 3,
      failed: 1,
      skipped: 0,
      budgetExhausted: false,
    });
    expect(dbMocks.recordSnapshots).toHaveBeenCalledTimes(1);
  });

  it('补全受时间预算约束：耗尽后停止发起新请求并标记 budgetExhausted', async () => {
    const repos = Array.from({ length: 5 }, (_, index) =>
      makeRepo({ fullName: `b/repo-${index}` }),
    );
    let clock = 0;
    upstreamMocks.fetchRepoDetail.mockImplementation(async (fullName: string) => {
      // 模拟每次详情请求消耗 5 秒预算
      clock += 5_000;
      return cached(
        makeRepo({
          fullName,
          createdAt: '2020-01-01T00:00:00Z',
          pushedAt: '2024-01-01T00:00:00Z',
        }),
      );
    });

    const result = await enrichMissingMetadata(repos, 10, {
      concurrency: 1,
      timeBudgetMs: 8_000,
      now: () => clock,
    });

    // 第一次 5s 后剩 3s 仍可发起第二次；第二次后 10s 超过 8s 预算，停止领取剩余 3 条
    expect(result).toEqual({
      attempted: 2,
      succeeded: 2,
      failed: 0,
      skipped: 3,
      budgetExhausted: true,
    });
  });

  it('单请求超出剩余预算时计入 failed，快照仍成功返回', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha' });
    const beta = makeRepo({ fullName: 'b/beta' });
    upstreamMocks.fetchTrending.mockResolvedValue(
      cached([makeTrending(alpha, 10, 2), makeTrending(beta, 90, 1)]),
    );
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));
    // 模拟上游请求挂起不返回：用假时钟精确推进到预算截止，告别真实 20ms sleep 的抖动
    upstreamMocks.fetchRepoDetail.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const pending = enrichMissingMetadata([alpha, beta], 10, {
        concurrency: 1,
        timeBudgetMs: 20,
      });
      await vi.advanceTimersByTimeAsync(20);
      const result = await pending;

      expect(result.attempted).toBe(1);
      expect(result.succeeded).toBe(0);
      expect(result.failed).toBe(1);
      expect(result.skipped).toBe(1);
      expect(result.budgetExhausted).toBe(true);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('存在失败或预算耗尽时输出一行补全汇总日志（P2-16）', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha' });
    const beta = makeRepo({ fullName: 'b/beta' });
    upstreamMocks.fetchRepoDetail.mockImplementation(async (fullName: string) => {
      if (fullName === 'a/alpha') throw new RepoNotFoundError(fullName);
      return cached(makeRepo({ fullName, createdAt: '2020-01-01T00:00:00Z', pushedAt: '2024-01-01T00:00:00Z' }));
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await enrichMissingMetadata([alpha, beta], 10, { concurrency: 1 });
      expect(result.failed).toBe(1);
      expect(result.succeeded).toBe(1);
      const summaryCall = warn.mock.calls.find(([message]) =>
        String(message).includes('快照补全汇总'),
      );
      expect(summaryCall?.[0]).toContain('attempted=2');
      expect(summaryCall?.[0]).toContain('succeeded=1');
      expect(summaryCall?.[0]).toContain('failed=1');
    } finally {
      warn.mockRestore();
    }
  });

  it('重复 fullName 去重后只请求一次，skipped 不重复计数', async () => {
    const duplicate = makeRepo({ fullName: 'd/same' });
    const complete = makeRepo({
      fullName: 'd/complete',
      createdAt: '2020-01-01T00:00:00Z',
      pushedAt: '2024-01-01T00:00:00Z',
    });
    upstreamMocks.fetchRepoDetail.mockResolvedValue(
      cached(
        makeRepo({
          fullName: 'd/same',
          createdAt: '2020-01-01T00:00:00Z',
          pushedAt: '2024-01-01T00:00:00Z',
        }),
      ),
    );

    const result = await enrichMissingMetadata([duplicate, duplicate, complete]);

    expect(result).toEqual({
      attempted: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
      budgetExhausted: false,
    });
    expect(upstreamMocks.fetchRepoDetail).toHaveBeenCalledTimes(1);
  });

  it('limit=0 时不发起请求，所有符合条件仓库计入 skipped 且不算预算耗尽', async () => {
    const repos = [makeRepo({ fullName: 'z/a' }), makeRepo({ fullName: 'z/b' })];

    const result = await enrichMissingMetadata(repos, 0);

    expect(result).toEqual({
      attempted: 0,
      succeeded: 0,
      failed: 0,
      skipped: 2,
      budgetExhausted: false,
    });
    expect(upstreamMocks.fetchRepoDetail).not.toHaveBeenCalled();
  });
});

describe('getHistoricalDashboardData 历史快照榜单', () => {
  it('返回当日快照值，delta 全为 null，并声明 historical 元信息', async () => {
    dbMocks.getRankedSnapshotForDate.mockResolvedValue([
      { fullName: 'b/beta', rank: 1, stars: 900, forks: 9, issues: 2 },
      { fullName: 'a/alpha', rank: 2, stars: 500, forks: 5, issues: 1 },
    ]);
    dbMocks.getRepos.mockResolvedValue([
      // 故意给与快照不同的 star，验证历史视图必须使用当日快照值
      makeRepo({ fullName: 'a/alpha', stars: 1, language: 'TypeScript' }),
      makeRepo({ fullName: 'b/beta', stars: 2, language: 'Go' }),
    ]);

    const data = await getHistoricalDashboardData({ date: '2026-01-02' });

    expect(data.historical).toBe(true);
    expect(data.snapshotDate).toBe('2026-01-02');
    expect(data.updatedAt).toBe('2026-01-02T00:00:00.000Z');
    expect(data.stale).toBe(false);
    expect(data.degraded).toBe(false);
    expect(data.sources).toEqual({ trending: true, search: true, snapshots: 2 });
    expect(data.items.map((item) => item.fullName)).toEqual(['b/beta', 'a/alpha']);
    expect(data.items[0].stars).toBe(900);
    expect(data.items[1].stars).toBe(500);
    for (const item of data.items) {
      expect(item.delta).toBeNull();
      expect(item.deltaSource).toBe('insufficient');
      expect(item.trendRank).toBeNull();
      expect(item.rankDelta).toBeNull();
    }
  });

  it('语言筛选在历史模式下同样生效', async () => {
    dbMocks.getRankedSnapshotForDate.mockResolvedValue([
      { fullName: 'b/beta', rank: 1, stars: 900, forks: 9, issues: 2 },
      { fullName: 'a/alpha', rank: 2, stars: 500, forks: 5, issues: 1 },
    ]);
    dbMocks.getRepos.mockResolvedValue([
      makeRepo({ fullName: 'a/alpha', language: 'TypeScript' }),
      makeRepo({ fullName: 'b/beta', language: 'Go' }),
    ]);

    const data = await getHistoricalDashboardData({ date: '2026-01-02', language: 'go' });

    expect(data.items.map((item) => item.fullName)).toEqual(['b/beta']);
    expect(data.total).toBe(1);
  });

  it('star-delta 维度按当日 star 降序，而不是按 ranks 表名次', async () => {
    // 名次第 1 的仓库当日 star 反而更低，用于证明排序口径是 star 而非 rank
    dbMocks.getRankedSnapshotForDate.mockResolvedValue([
      { fullName: 'a/alpha', rank: 1, stars: 100, forks: 1, issues: 0 },
      { fullName: 'b/beta', rank: 2, stars: 900, forks: 1, issues: 0 },
    ]);
    dbMocks.getRepos.mockResolvedValue([
      makeRepo({ fullName: 'a/alpha' }),
      makeRepo({ fullName: 'b/beta' }),
    ]);

    const data = await getHistoricalDashboardData({
      date: '2026-01-02',
      dimension: 'star-delta',
    });

    expect(data.items.map((item) => item.fullName)).toEqual(['b/beta', 'a/alpha']);
  });

  it('元数据缺失的仓库用当日快照值构造最小记录', async () => {
    dbMocks.getRankedSnapshotForDate.mockResolvedValue([
      { fullName: 'ghost/repo', rank: 1, stars: 42, forks: 4, issues: 2 },
    ]);
    dbMocks.getRepos.mockResolvedValue([]);

    const data = await getHistoricalDashboardData({ date: '2026-01-02' });

    const [item] = data.items;
    expect(item.fullName).toBe('ghost/repo');
    expect(item.owner).toBe('ghost');
    expect(item.name).toBe('repo');
    expect(item.description).toBeNull();
    expect(item.language).toBeNull();
    expect(item.topics).toEqual([]);
    expect(item.createdAt).toBeNull();
    expect(item.url).toBe('https://github.com/ghost/repo');
    expect(item.avatarUrl).toBe('https://github.com/ghost.png');
    expect(item.stars).toBe(42);
  });

  it('非法日期格式、非真实日历日期与未来日期都抛 InvalidQueryError', async () => {
    for (const date of ['2026/01/02', '2026-02-31', '9999-12-31']) {
      await expect(getHistoricalDashboardData({ date })).rejects.toBeInstanceOf(
        InvalidQueryError,
      );
    }
    // 参数非法时不应读取数据库
    expect(dbMocks.getRankedSnapshotForDate).not.toHaveBeenCalled();
  });

  it('历史 new-repos 以所选快照日期为锚点，而不是今天（P1-3）', async () => {
    dbMocks.getRankedSnapshotForDate.mockResolvedValue([
      { fullName: 'new/in-window', rank: 1, stars: 500, forks: 1, issues: 0 },
      { fullName: 'new/boundary', rank: 2, stars: 300, forks: 1, issues: 0 },
      { fullName: 'new/too-old', rank: 3, stars: 900, forks: 1, issues: 0 },
    ]);
    dbMocks.getRepos.mockResolvedValue([
      // 历史日期 2025-01-10 的 weekly 窗口下界为 2025-01-03
      makeRepo({ fullName: 'new/in-window', createdAt: '2025-01-08T10:00:00Z' }),
      makeRepo({ fullName: 'new/boundary', createdAt: '2025-01-03T00:00:00Z' }),
      makeRepo({ fullName: 'new/too-old', createdAt: '2025-01-02T23:59:59Z' }),
    ]);

    const data = await getHistoricalDashboardData({
      date: '2025-01-10',
      window: 'weekly',
      dimension: 'new-repos',
    });

    expect(data.items.map((item) => item.fullName)).toEqual(['new/in-window', 'new/boundary']);
    expect(data.totals.newRepos).toBe(2);
  });

  it('该日期没有任何快照时抛 SnapshotDateNotFoundError（供 API 层映射 404）', async () => {
    dbMocks.getRankedSnapshotForDate.mockResolvedValue([]);

    const error = await getHistoricalDashboardData({ date: '2026-01-02' }).catch((e) => e);

    expect(error).toBeInstanceOf(SnapshotDateNotFoundError);
    expect((error as SnapshotDateNotFoundError).date).toBe('2026-01-02');
    expect(dbMocks.getRepos).not.toHaveBeenCalled();
  });

  it('历史视图请求 window=all 抛专用错误且优先于「无快照」判断，不读取快照表', async () => {
    // 故意让快照表返回空：如果校验顺序靠后，这里会变成 SnapshotDateNotFoundError(404)
    dbMocks.getRankedSnapshotForDate.mockResolvedValue([]);

    const error = await getHistoricalDashboardData({
      date: '2026-01-02',
      window: 'all',
    }).catch((e) => e);

    expect(error).toBeInstanceOf(HistoricalAllWindowUnsupportedError);
    expect(error).not.toBeInstanceOf(SnapshotDateNotFoundError);
    expect(error.message).toContain('历史快照');
    expect(error.message).toContain('全部时间');
    // 历史 all 在读取任何快照数据之前就被拒绝
    expect(dbMocks.getRankedSnapshotForDate).not.toHaveBeenCalled();
    expect(dbMocks.getRepos).not.toHaveBeenCalled();
  });

  it('实时 window=all 仍正常返回累计 star 榜单（历史 all 限制不波及实时）', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha', stars: 9000 });
    upstreamMocks.searchRepos.mockResolvedValue(cached([alpha]));

    const data = await getDashboardData({ window: 'all' });

    expect(data.window).toBe('all');
    expect(data.historical).toBe(false);
    expect(data.items.map((item) => item.fullName)).toEqual(['a/alpha']);
    expect(data.items[0]).toMatchObject({ delta: null, deltaSource: 'insufficient' });
  });

  it('实时路径返回 historical=false 与 snapshotDate=null', async () => {
    upstreamMocks.fetchTrending.mockResolvedValue(cached([]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    const data = await getDashboardData();

    expect(data.historical).toBe(false);
    expect(data.snapshotDate).toBeNull();
  });
});

describe('getDashboardData 回填库内已补全的元数据', () => {
  it('Trending 独有仓库用库内补全的 createdAt/topics 覆盖占位值', async () => {
    const trendingRepo = makeRepo({
      fullName: 'trend/only',
      createdAt: null,
      pushedAt: null,
      license: null,
      topics: [],
      issues: 0,
    });
    upstreamMocks.fetchTrending.mockResolvedValue(cached([makeTrending(trendingRepo, 120, 1)]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));
    // 快照后的 enrichMissingMetadata 已把详情写进 repos 表
    dbMocks.getRepos.mockResolvedValue([
      makeRepo({
        fullName: 'trend/only',
        createdAt: '2025-10-30T11:49:48Z',
        pushedAt: '2026-12-10T01:34:13Z',
        license: 'Apache-2.0',
        topics: ['agent', 'memory'],
        issues: 42,
      }),
    ]);

    const data = await getDashboardData({ window: 'weekly', limit: 5 });

    const item = data.items[0];
    expect(item.createdAt).toBe('2025-10-30T11:49:48Z');
    expect(item.pushedAt).toBe('2026-12-10T01:34:13Z');
    expect(item.license).toBe('Apache-2.0');
    expect(item.topics).toEqual(['agent', 'memory']);
    expect(item.issues).toBe(42);
    // 只对 Trending 独有的仓库查库，Search 已带完整元数据的不必再读
    expect(dbMocks.getRepos).toHaveBeenCalledWith(['trend/only']);
  });

  it('上游已有值的字段不被库内旧数据覆盖', async () => {
    const rich = makeRepo({
      fullName: 'search/hit',
      createdAt: '2026-01-01T00:00:00Z',
      pushedAt: '2026-06-01T00:00:00Z',
      topics: ['kubernetes'],
      issues: 7,
    });
    const trendingOnly = makeRepo({ fullName: 'trend/only', createdAt: null, topics: [] });
    upstreamMocks.fetchTrending.mockResolvedValue(
      cached([makeTrending(rich, 100, 1), makeTrending(trendingOnly, 50, 2)]),
    );
    upstreamMocks.searchRepos.mockResolvedValue(cached([rich]));
    dbMocks.getRepos.mockResolvedValue([
      makeRepo({
        fullName: 'trend/only',
        createdAt: '2024-01-01T00:00:00Z',
        topics: ['stale'],
        // 库内 issue 数为 0，不应把上游的 0 覆盖成奇怪的负数或旧值
        issues: 0,
      }),
    ]);

    const data = await getDashboardData({ window: 'weekly', limit: 5 });
    const byName = new Map(data.items.map((item) => [item.fullName, item]));

    expect(byName.get('search/hit')?.topics).toEqual(['kubernetes']);
    expect(byName.get('search/hit')?.issues).toBe(7);
    // Trend 独有仓库拿到库内创建时间，但 issue 数保持上游的 0（库里也是 0）
    expect(byName.get('trend/only')?.createdAt).toBe('2024-01-01T00:00:00Z');
    expect(byName.get('trend/only')?.issues).toBe(5);
  });
});

describe('追踪池合并（universe）', () => {
  /** 今天的 UTC 日期：增量榜新鲜度判断只接受不早于昨天 */
  function utcToday(): string {
    return new Date().toISOString().slice(0, 10);
  }

  it('只补候选池没有的仓库：Trending 条目保留官方增量，追踪池条目使用预计算增量', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha', stars: 500, language: 'Go' });
    const fresh = makeRepo({ fullName: 'u/new', stars: 10_000, language: 'Rust' });
    upstreamMocks.fetchTrending.mockResolvedValue(cached([makeTrending(alpha, 50, 1)]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));
    dbMocks.getLatestDeltaRanks.mockResolvedValue({
      date: utcToday(),
      rows: [
        { fullName: 'u/new', delta: 900, stars: 10_000 },
        // 同名条目不应覆盖 Trending 的官方增量（Trending 的 24h 增量更精确）
        { fullName: 'a/alpha', delta: 9_999, stars: 500 },
      ],
    });
    dbMocks.getRepos.mockResolvedValue([fresh]);

    const data = await getDashboardData({ window: 'weekly', limit: 10 });
    const byName = new Map(data.items.map((item) => [item.fullName, item]));

    expect(byName.get('u/new')).toMatchObject({ delta: 900, deltaSource: 'snapshot' });
    expect(byName.get('a/alpha')).toMatchObject({ delta: 50, deltaSource: 'trending' });
    expect(data.universeTracked).toBe(true);
    // 预计算条目不再进入快照历史批量读取，避免把整池历史拉进内存
    expect(dbMocks.getSnapshotHistories).toHaveBeenCalledWith(['a/alpha'], 7);
    // 聚合也应包含追踪池条目（Rust 只在追踪池仓库里出现）
    expect(data.languages.map((stat) => stat.language)).toContain('Rust');
  });

  it('语言/主题/关键词筛选同样作用于追踪池条目，全部被筛掉时 universeTracked=false', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha', stars: 500, language: 'Go' });
    const fresh = makeRepo({ fullName: 'u/new', stars: 10_000, language: 'Rust' });
    upstreamMocks.fetchTrending.mockResolvedValue(cached([makeTrending(alpha, 50, 1)]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));
    dbMocks.getLatestDeltaRanks.mockResolvedValue({
      date: utcToday(),
      rows: [{ fullName: 'u/new', delta: 900, stars: 10_000 }],
    });
    dbMocks.getRepos.mockResolvedValue([fresh]);

    const data = await getDashboardData({ window: 'weekly', limit: 10, language: 'Go' });

    expect(data.items.map((item) => item.fullName)).toEqual(['a/alpha']);
    // 池里确实合并了条目，但被筛选掉后不应再提示「包含追踪池数据」
    expect(data.universeTracked).toBe(false);
  });

  it('增量榜早于昨天时整体忽略并警告，不拉取追踪池元数据', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha', stars: 500 });
    upstreamMocks.fetchTrending.mockResolvedValue(cached([makeTrending(alpha, 50, 1)]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([alpha]));
    dbMocks.getLatestDeltaRanks.mockResolvedValue({
      date: daysAgo(3),
      rows: [{ fullName: 'u/late', delta: 900, stars: 10_000 }],
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const data = await getDashboardData({ window: 'weekly', limit: 10 });

    expect(data.items.map((item) => item.fullName)).toEqual(['a/alpha']);
    expect(data.universeTracked).toBe(false);
    expect(dbMocks.getRepos).not.toHaveBeenCalledWith(['u/late']);
    expect(warn).toHaveBeenCalled();
  });

  it('读取增量榜失败时降级为原候选池，仪表盘仍返回 200 语义的数据', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha', stars: 500 });
    upstreamMocks.fetchTrending.mockResolvedValue(cached([makeTrending(alpha, 50, 1)]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([alpha]));
    dbMocks.getLatestDeltaRanks.mockRejectedValue(new Error('delta_ranks unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const data = await getDashboardData({ window: 'weekly', limit: 10 });

    expect(data.degraded).toBe(false);
    expect(data.items.map((item) => item.fullName)).toEqual(['a/alpha']);
    expect(data.universeTracked).toBe(false);
  });

  it('all 窗口不合并追踪池（该窗口按总 star 排序，追踪池已在 Search 结果中）', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha', stars: 500 });
    upstreamMocks.fetchTrending.mockResolvedValue(cached([makeTrending(alpha, 50, 1)]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([alpha]));

    const data = await getDashboardData({ window: 'all', limit: 10 });

    expect(dbMocks.getLatestDeltaRanks).not.toHaveBeenCalled();
    expect(data.universeTracked).toBe(false);
  });
});

describe('快照后的追踪池刷新', () => {
  it('universe=true 时先刷新追踪池，再计算并写入快照名次，并透出 universe 结果', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha', stars: 500 });
    upstreamMocks.fetchTrending.mockResolvedValue(cached([makeTrending(alpha, 50, 1)]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));
    universeMocks.refreshUniverse.mockResolvedValue({
      ok: true,
      requested: 3,
      fetched: 2,
      pages: 3,
      deltaRanks: 6,
    });

    const result = await fetchAndPersistSnapshot('weekly', true);

    expect(universeMocks.refreshUniverse).toHaveBeenCalledTimes(1);
    expect(result.universe).toEqual({
      ok: true,
      requested: 3,
      fetched: 2,
      pages: 3,
      deltaRanks: 6,
    });
    // 两个字段并存：补全统计照常返回，追踪池失败也不会吞掉它
    expect(result.enriched).toBeDefined();
    // 先刷新追踪池（改写当天 delta_ranks），再写 ranks，保证快照与实时读取同一版增量榜（P1-1）
    expect(universeMocks.refreshUniverse.mock.invocationCallOrder[0]).toBeLessThan(
      dbMocks.recordSnapshots.mock.invocationCallOrder[0],
    );
  });

  it('同一数据下实时榜单顺序与当日 ranks 顺序一致（快照差值优先于 Trending 官方增量，P1-1）', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha', stars: 500 });
    const beta = makeRepo({ fullName: 'b/beta', stars: 900 });
    // alpha 的 Trending 官方增量（30）低于 beta（80），但 alpha 有覆盖 weekly 窗口的
    // 快照历史（400 → 500，增量 100），实时榜单应把 alpha 排在第 1。
    upstreamMocks.fetchTrending.mockResolvedValue(
      cached([makeTrending(alpha, 30, 2), makeTrending(beta, 80, 1)]),
    );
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

    await fetchAndPersistSnapshot('weekly');
    const recorded = dbMocks.recordSnapshots.mock.calls[0][2] as Array<{
      fullName: string;
      rank: number;
    }>;
    const live = await getDashboardData({ window: 'weekly', limit: 50 });

    // 快照写名次必须使用与实时一致的增量口径，而不是空历史下的 Trending 增量
    expect(recorded.map((entry) => entry.fullName)).toEqual(['a/alpha', 'b/beta']);
    expect(recorded.map((entry) => entry.rank)).toEqual([1, 2]);
    expect(live.items.map((item) => item.fullName)).toEqual(
      recorded.map((entry) => entry.fullName),
    );
    expect(live.items[0]).toMatchObject({ fullName: 'a/alpha', delta: 100, deltaSource: 'snapshot' });
  });

  it('未请求追踪池时 SnapshotResult.universe 为 null', async () => {
    upstreamMocks.fetchTrending.mockResolvedValue(cached([]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    const result = await fetchAndPersistSnapshot('daily');

    expect(universeMocks.refreshUniverse).not.toHaveBeenCalled();
    expect(result.universe).toBeNull();
  });

  it('复用在途快照时，带 universe 的调用在原任务成功后补做刷新，且不重复抓取', async () => {
    const alpha = makeRepo({ fullName: 'a/alpha', stars: 500 });
    upstreamMocks.fetchTrending.mockResolvedValue(cached([makeTrending(alpha, 50, 1)]));
    upstreamMocks.searchRepos.mockResolvedValue(cached([]));

    const plain = fetchAndPersistSnapshot('monthly');
    const withUniverse = fetchAndPersistSnapshot('monthly', true);
    const [plainResult, universeResult] = await Promise.all([plain, withUniverse]);

    expect(upstreamMocks.fetchTrending).toHaveBeenCalledTimes(1);
    expect(plainResult.universe).toBeNull();
    expect(universeResult).not.toBe(plainResult);
    expect(universeResult.universe?.ok).toBe(true);
    expect(universeMocks.refreshUniverse).toHaveBeenCalledTimes(1);
  });
});
