import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RepoNotFoundError } from '../github/search';
import type { CachedResult, RepoRecord, TrendingEntry } from '../types';
import { shiftDate, todayUtc } from '../utils';
import { setDbDriver } from '../db/driver';
import { createSqliteDriver } from '../db/sqlite-driver';
import {
  getRanksAt,
  getSnapshotAt,
  getSnapshotHistory,
  recordSnapshots,
  recordUniverseSnapshots,
  replaceDeltaRanks,
  upsertRepos,
} from '../db';
import type { UniverseResult } from './universe';
import { fetchAndPersistSnapshot, getDashboardData } from './service';

/**
 * 快照名次与实时榜单一致性的真实 SQLite 集成测试（P1-1）。
 *
 * 与其他 service 单测不同：这里不 mock 数据库，注入 better-sqlite3 内存驱动，
 * 才能真实覆盖「写入前历史只有 1 个点 → 写入后变为 2 个点」的状态变化，
 * 以及 universe=1 刷新改写 delta_ranks 后快照与实时读取同一版增量榜的时序。
 * 仅 mock 上游网络模块与追踪池编排，保证不发真实请求。
 */

/** 上游数据源 mock */
const upstreamMocks = vi.hoisted(() => ({
  fetchTrending: vi.fn(),
  searchRepos: vi.fn(),
  fetchRepoDetail: vi.fn(),
}));

/** 追踪池刷新 mock：测试内会替换实现，模拟刷新写入当天 delta_ranks 与 repos/snapshots */
const universeMocks = vi.hoisted(() => ({ refreshUniverse: vi.fn() }));

vi.mock('../github/trending', () => ({ fetchTrending: upstreamMocks.fetchTrending }));
vi.mock('../github/search', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../github/search')>();
  return {
    ...actual,
    searchRepos: upstreamMocks.searchRepos,
    fetchRepoDetail: upstreamMocks.fetchRepoDetail,
  };
});
vi.mock('./universe', () => ({
  UNIVERSE_TOP_N: 200,
  refreshUniverse: universeMocks.refreshUniverse,
}));

let sqlite: ReturnType<typeof createSqliteDriver>;

/** 构造上游缓存结果包装 */
function cached<T>(value: T, stale = false): CachedResult<T> {
  return { value, stale, fetchedAt: '2026-01-01T00:00:00.000Z' };
}

/** 构造元数据完整的仓库记录（createdAt/pushedAt 非空，避免触发详情补全请求） */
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
    createdAt: '2020-01-01T00:00:00Z',
    pushedAt: '2025-01-01T00:00:00Z',
    license: 'MIT',
    topics: [],
    url: `https://github.com/${overrides.fullName}`,
    avatarUrl: '',
    ...overrides,
  };
}

/** 构造 Trending 条目 */
function makeTrending(repo: RepoRecord, delta: number, rank: number): TrendingEntry {
  return { repo, delta, rank };
}

/** 读取指定日期窗口的名次顺序（按 rank 升序的仓库全名数组） */
async function rankedNames(window: 'daily' | 'weekly', date: string): Promise<string[]> {
  const ranks = await getRanksAt(window, date);
  return [...ranks.entries()].sort((a, b) => a[1] - b[1]).map(([fullName]) => fullName);
}

beforeEach(() => {
  vi.clearAllMocks();
  sqlite = createSqliteDriver(':memory:');
  setDbDriver(sqlite);
  upstreamMocks.searchRepos.mockResolvedValue(cached([]));
  upstreamMocks.fetchRepoDetail.mockRejectedValue(new RepoNotFoundError('test/repo'));
  universeMocks.refreshUniverse.mockResolvedValue({
    ok: true,
    requested: 3,
    fetched: 0,
    pages: 0,
    deltaRanks: 0,
  } satisfies UniverseResult);
});

afterEach(() => {
  setDbDriver(null);
  sqlite.close();
});

describe('快照名次与实时榜单一致（真实 SQLite，P1-1）', () => {
  it('daily 窗口仅有昨天一个快照点时，写入 ranks 的顺序与实时榜单及 deltaSource 一致', async () => {
    const today = todayUtc();
    const yesterday = shiftDate(today, -1);
    const alphaToday = makeRepo({ fullName: 'a/alpha', stars: 1100 });
    const betaToday = makeRepo({ fullName: 'b/beta', stars: 2100 });

    // 昨天只有一个快照点：alpha 1000、beta 2050
    await upsertRepos([alphaToday, betaToday]);
    await recordSnapshots(yesterday, 'daily', [
      { fullName: 'a/alpha', stars: 1000, forks: 10, issues: 5, rank: 2 },
      { fullName: 'b/beta', stars: 2050, forks: 10, issues: 5, rank: 1 },
    ]);
    // 写快照前 history.length 只有 1（昨天），不足 computeDelta 的 >= 2 判据
    expect(await getSnapshotHistory('a/alpha', 1)).toHaveLength(1);

    // alpha 的真实快照增量 100 高于 beta 的 50，但 alpha 的 Trending 官方增量（30）低于 beta（80）：
    // 若写前不把今天当前值纳入历史，ranks 会按 Trending 排成 beta 在前。
    upstreamMocks.fetchTrending.mockResolvedValue(
      cached([makeTrending(alphaToday, 30, 2), makeTrending(betaToday, 80, 1)]),
    );

    await fetchAndPersistSnapshot('daily');

    // 写入后历史从 1 个点变为 [昨天, 今天] 2 个点
    const historyAfter = await getSnapshotHistory('a/alpha', 1);
    expect(historyAfter).toHaveLength(2);
    expect(historyAfter.map((point) => point.date)).toEqual([yesterday, today]);

    // 实时榜单与当日 ranks 都按快照差值排序，且来源一致
    const live = await getDashboardData({ window: 'daily', limit: 50 });
    expect(await rankedNames('daily', today)).toEqual(['a/alpha', 'b/beta']);
    expect(live.items.map((item) => item.fullName)).toEqual(['a/alpha', 'b/beta']);
    expect(live.items.map((item) => item.delta)).toEqual([100, 50]);
    expect(live.items.map((item) => item.deltaSource)).toEqual(['snapshot', 'snapshot']);
  });

  it('universe=1 时先刷新追踪池再写 ranks，快照顺序与随后实时榜单一致', async () => {
    const today = todayUtc();
    const yesterday = shiftDate(today, -1);
    const trend = makeRepo({ fullName: 't/trend', stars: 500 });
    const oldUniverse = makeRepo({ fullName: 'u/old', stars: 5000, language: 'Go' });
    const newUniverse = makeRepo({ fullName: 'u/new', stars: 1900, language: 'Rust' });

    await upsertRepos([trend, oldUniverse]);
    // 昨天的增量榜里有 u/old（700）；今天刷新后它被 u/new（900）取代
    await replaceDeltaRanks(yesterday, 'daily', [
      { fullName: 'u/old', delta: 700, stars: 5000 },
    ]);
    upstreamMocks.fetchTrending.mockResolvedValue(cached([makeTrending(trend, 50, 1)]));

    universeMocks.refreshUniverse.mockImplementation(async () => {
      const date = todayUtc();
      await upsertRepos([newUniverse]);
      await recordUniverseSnapshots(date, [
        { fullName: 'u/new', stars: 1900, forks: 10, issues: 5 },
      ]);
      await replaceDeltaRanks(date, 'daily', [
        { fullName: 'u/new', delta: 900, stars: 1900 },
      ]);
      return { ok: true, requested: 3, fetched: 1, pages: 1, deltaRanks: 1 };
    });

    const result = await fetchAndPersistSnapshot('daily', true);
    expect(result.universe?.ok).toBe(true);

    // ranks 必须基于刷新后的今日增量榜：u/new 第一、t/trend 第二，不能残留昨天榜单里的 u/old
    const rankOrder = await rankedNames('daily', today);
    expect(rankOrder).toEqual(['u/new', 't/trend']);
    expect(rankOrder).not.toContain('u/old');

    // 随后实时榜单读取同一版 delta_ranks 与同一批快照，顺序与来源完全一致
    const live = await getDashboardData({ window: 'daily', limit: 50 });
    expect(live.items.map((item) => item.fullName)).toEqual(rankOrder);
    expect(live.items.map((item) => item.deltaSource)).toEqual(['snapshot', 'trending']);
    expect(live.items[0]).toMatchObject({ fullName: 'u/new', delta: 900, deltaSource: 'snapshot' });
    expect(live.universeTracked).toBe(true);
  });

  it('复用在途普通快照时，带 universe 的调用补刷新后重排并覆盖当日 ranks，与实时榜单一致', async () => {
    const today = todayUtc();
    const yesterday = shiftDate(today, -1);
    const trend = makeRepo({ fullName: 't/trend', stars: 500 });
    const oldUniverse = makeRepo({ fullName: 'u/old', stars: 5000, language: 'Go' });
    const newUniverse = makeRepo({ fullName: 'u/new', stars: 1900, language: 'Rust' });

    await upsertRepos([trend, oldUniverse]);
    // 昨天增量榜为 u/old（700）：普通快照先启动时会把它并入候选池并写入今日 ranks
    await replaceDeltaRanks(yesterday, 'daily', [
      { fullName: 'u/old', delta: 700, stars: 5000 },
    ]);

    // 用延迟 Promise 卡住 Trending 抓取，保证 universe 调用一定落在普通快照的在途窗口内
    let resolveTrending!: (value: CachedResult<TrendingEntry[]>) => void;
    upstreamMocks.fetchTrending.mockReturnValue(
      new Promise<CachedResult<TrendingEntry[]>>((resolve) => {
        resolveTrending = resolve;
      }),
    );

    // 模拟追踪池刷新：写入新条目 u/new，并把今日增量榜从 u/old 改写为 u/new（900）
    universeMocks.refreshUniverse.mockImplementation(async () => {
      const date = todayUtc();
      await upsertRepos([newUniverse]);
      await recordUniverseSnapshots(date, [
        { fullName: 'u/new', stars: 1900, forks: 10, issues: 5 },
      ]);
      await replaceDeltaRanks(date, 'daily', [
        { fullName: 'u/new', delta: 900, stars: 1900 },
      ]);
      return { ok: true, requested: 3, fetched: 1, pages: 1, deltaRanks: 1 };
    });

    const plain = fetchAndPersistSnapshot('daily');
    const withUniverse = fetchAndPersistSnapshot('daily', true);
    resolveTrending(cached([makeTrending(trend, 50, 1)]));
    const [plainResult, universeResult] = await Promise.all([plain, withUniverse]);

    // 不重复抓取上游；普通调用返回原结果，带 universe 的调用返回补刷新后的结果
    expect(upstreamMocks.fetchTrending).toHaveBeenCalledTimes(1);
    expect(universeMocks.refreshUniverse).toHaveBeenCalledTimes(1);
    expect(plainResult.universe).toBeNull();
    expect(universeResult.universe?.ok).toBe(true);

    // 重排必须覆盖普通快照写入的旧 ranks：不能残留 u/old，且顺序按刷新后的增量榜
    const rankOrder = await rankedNames('daily', today);
    expect(rankOrder).toEqual(['u/new', 't/trend']);
    expect(rankOrder).not.toContain('u/old');

    // 随后实时榜单读取同一版 delta_ranks 与覆盖后的今日快照，顺序和来源保持一致
    const live = await getDashboardData({ window: 'daily', limit: 50 });
    expect(live.items.map((item) => item.fullName)).toEqual(rankOrder);
    expect(live.items.map((item) => item.deltaSource)).toEqual(['snapshot', 'trending']);
    expect(live.items[0]).toMatchObject({ fullName: 'u/new', delta: 900, deltaSource: 'snapshot' });
  });

  it('候选池超过 100 个仓库时仅持久化前 100 名，实时前 50 顺序与 ranks 一致', async () => {
    const today = todayUtc();
    // 101 个仓库的官方增量依次递减，第 101 名（r/100）落在 MAX_SNAPSHOT_REPOS 边界之外
    const repos = Array.from({ length: 101 }, (_, index) =>
      makeRepo({ fullName: `r/${String(index).padStart(3, '0')}`, stars: 1000 - index }),
    );
    upstreamMocks.fetchTrending.mockResolvedValue(
      cached(repos.map((repo, index) => makeTrending(repo, 101 - index, index + 1))),
    );

    const result = await fetchAndPersistSnapshot('daily');
    expect(result.snapshots).toBe(100);

    const rankOrder = await rankedNames('daily', today);
    expect(rankOrder).toHaveLength(100);
    expect(rankOrder[0]).toBe('r/000');
    expect(rankOrder[99]).toBe('r/099');
    // 第 101 名不写入当日快照与 ranks，避免单次事务写入过多行
    expect(rankOrder).not.toContain('r/100');
    expect(await getSnapshotAt('r/100', today)).toBeNull();

    // 实时榜单可见范围（limit 上限 50）与持久化 ranks 前 50 顺序一致
    const live = await getDashboardData({ window: 'daily', limit: 50 });
    expect(live.items.map((item) => item.fullName)).toEqual(rankOrder.slice(0, 50));
  });
});
