import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepoRecord } from '../types';
import {
  DELTA_RANKS_RETENTION_DAYS,
  UNIVERSE_PAGES,
  UNIVERSE_PAGES_NO_TOKEN,
  UNIVERSE_SNAPSHOT_RETENTION_DAYS,
  UNIVERSE_TOP_N,
  refreshUniverse,
} from './universe';

/**
 * 追踪池编排层（refreshUniverse）单测。
 *
 * 数据库与 Search 采集全部 mock：这里验证的是「同日跳过、失败不抛、写入顺序、
 * 三窗口汇总、清理与标记」这些编排语义，SQL 与分页细节分别在
 * db/index.test.ts 与 github/search.test.ts 覆盖。
 */

const dbMocks = vi.hoisted(() => ({
  computeUniverseDeltas: vi.fn(),
  getUniverseRefreshRecord: vi.fn(),
  getUniverseRefreshedAt: vi.fn(),
  markUniverseRefreshed: vi.fn(),
  pruneDeltaRanks: vi.fn(),
  pruneUniverseSnapshots: vi.fn(),
  recordUniverseMembers: vi.fn(),
  recordUniverseSnapshots: vi.fn(),
  replaceDeltaRanks: vi.fn(),
  upsertRepos: vi.fn(),
}));

const searchMocks = vi.hoisted(() => ({ fetchTopStarsRepos: vi.fn() }));

vi.mock('../db', () => dbMocks);
vi.mock('../github/search', () => ({ fetchTopStarsRepos: searchMocks.fetchTopStarsRepos }));

/** 今天的 UTC 日期，与 refreshUniverse 内部判断一致 */
function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function makeRepo(fullName: string, stars = 10_000): RepoRecord {
  const [owner, name] = fullName.split('/');
  return {
    fullName,
    owner,
    name,
    description: null,
    language: 'TypeScript',
    stars,
    forks: 1,
    issues: 1,
    createdAt: '2020-01-01T00:00:00Z',
    pushedAt: '2025-01-01T00:00:00Z',
    license: 'MIT',
    topics: ['stars'],
    url: `https://github.com/${fullName}`,
    avatarUrl: '',
  };
}

const originalToken = process.env.GITHUB_TOKEN;

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.GITHUB_TOKEN;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});

  dbMocks.getUniverseRefreshRecord.mockResolvedValue(null);
  dbMocks.getUniverseRefreshedAt.mockResolvedValue(null);
  dbMocks.upsertRepos.mockResolvedValue(undefined);
  dbMocks.recordUniverseSnapshots.mockResolvedValue(undefined);
  dbMocks.recordUniverseMembers.mockResolvedValue(undefined);
  dbMocks.computeUniverseDeltas.mockResolvedValue([
    { fullName: 'top/a', delta: 10, stars: 10_000 },
  ]);
  dbMocks.replaceDeltaRanks.mockResolvedValue(undefined);
  dbMocks.pruneDeltaRanks.mockResolvedValue(0);
  dbMocks.pruneUniverseSnapshots.mockResolvedValue(0);
  dbMocks.markUniverseRefreshed.mockResolvedValue(undefined);
  searchMocks.fetchTopStarsRepos.mockResolvedValue({
    repos: [makeRepo('top/a'), makeRepo('top/b', 9_000)],
    pages: 3,
  });
});

afterEach(() => {
  if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = originalToken;
  vi.restoreAllMocks();
});

describe('refreshUniverse 同日去重', () => {
  it('标记日期等于今天且有上次摘要时原样返回摘要，并标记 deduped', async () => {
    const saved = { ok: true, requested: UNIVERSE_PAGES, fetched: 300, pages: 3, deltaRanks: 42 };
    dbMocks.getUniverseRefreshRecord.mockResolvedValue({ date: today(), result: saved });

    const result = await refreshUniverse();

    expect(searchMocks.fetchTopStarsRepos).not.toHaveBeenCalled();
    expect(dbMocks.upsertRepos).not.toHaveBeenCalled();
    expect(result).toEqual({ ...saved, deduped: true });
  });

  it('旧标记只有日期没有摘要时返回明确的 deduped 零计数，而不是伪造成功摘要', async () => {
    dbMocks.getUniverseRefreshRecord.mockResolvedValue({ date: today() });

    const result = await refreshUniverse();

    expect(searchMocks.fetchTopStarsRepos).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      requested: UNIVERSE_PAGES_NO_TOKEN,
      fetched: 0,
      pages: 0,
      deltaRanks: 0,
      deduped: true,
    });
  });

  it('force=true 时跳过同日判断，允许人工补跑', async () => {
    dbMocks.getUniverseRefreshRecord.mockResolvedValue({ date: today() });

    const result = await refreshUniverse({ force: true });

    expect(searchMocks.fetchTopStarsRepos).toHaveBeenCalledWith(UNIVERSE_PAGES_NO_TOKEN);
    expect(result.ok).toBe(true);
    expect(result.fetched).toBe(2);
  });

  it('读取标记失败时按「未刷新」处理，继续抓取而不是让当天永久跳过', async () => {
    dbMocks.getUniverseRefreshRecord.mockRejectedValue(new Error('db down'));

    const result = await refreshUniverse();

    expect(searchMocks.fetchTopStarsRepos).toHaveBeenCalled();
    expect(result.ok).toBe(true);
  });
});

describe('refreshUniverse 成功路径', () => {
  it('抓取 → upsert → 写快照 → 三窗口预计算 → 清理 → 写标记，并汇总摘要字段', async () => {
    // 用拼接构造假令牌，避免测试文件里出现看起来像真实密钥的字符串
    process.env.GITHUB_TOKEN = ['unit', 'test', 'token'].join('-');
    dbMocks.computeUniverseDeltas.mockImplementation(async (_date: string, window: string) => {
      const size = window === 'daily' ? 3 : window === 'weekly' ? 2 : 1;
      return Array.from({ length: size }, (_, index) => ({
        fullName: `top/${window}-${index}`,
        delta: 100 - index,
        stars: 10_000,
      }));
    });

    const result = await refreshUniverse();

    // 有 Token 时请求 10 页，但摘要里的 pages 以实际上游返回为准
    expect(searchMocks.fetchTopStarsRepos).toHaveBeenCalledWith(UNIVERSE_PAGES);
    expect(dbMocks.upsertRepos).toHaveBeenCalledWith([
      expect.objectContaining({ fullName: 'top/a' }),
      expect.objectContaining({ fullName: 'top/b' }),
    ]);
    expect(dbMocks.recordUniverseSnapshots).toHaveBeenCalledWith(
      today(),
      expect.arrayContaining([
        expect.objectContaining({ fullName: 'top/a', stars: 10_000 }),
      ]),
    );
    expect(dbMocks.recordUniverseMembers).toHaveBeenCalledWith(today(), ['top/a', 'top/b']);
    expect(dbMocks.computeUniverseDeltas).toHaveBeenCalledTimes(3);
    expect(dbMocks.computeUniverseDeltas).toHaveBeenCalledWith(today(), 'daily', 1, UNIVERSE_TOP_N);
    expect(dbMocks.computeUniverseDeltas).toHaveBeenCalledWith(today(), 'weekly', 7, UNIVERSE_TOP_N);
    expect(dbMocks.computeUniverseDeltas).toHaveBeenCalledWith(today(), 'monthly', 30, UNIVERSE_TOP_N);
    expect(dbMocks.replaceDeltaRanks).toHaveBeenCalledTimes(3);
    expect(dbMocks.pruneDeltaRanks).toHaveBeenCalledWith(DELTA_RANKS_RETENTION_DAYS);
    expect(dbMocks.pruneUniverseSnapshots).toHaveBeenCalledWith(
      UNIVERSE_SNAPSHOT_RETENTION_DAYS,
    );

    const expectedSummary = {
      ok: true,
      requested: UNIVERSE_PAGES,
      fetched: 2,
      pages: 3,
      deltaRanks: 6,
    };
    expect(result).toEqual(expectedSummary);
    // 标记同时保存摘要，供同日去重时原样返回（P2-8）
    expect(dbMocks.markUniverseRefreshed).toHaveBeenCalledWith(today(), expectedSummary);

    // 标记必须发生在所有写入之后：否则中途失败当天不会再重试
    const markOrder = dbMocks.markUniverseRefreshed.mock.invocationCallOrder[0];
    expect(dbMocks.upsertRepos.mock.invocationCallOrder[0]).toBeLessThan(markOrder);
    expect(dbMocks.replaceDeltaRanks.mock.invocationCallOrder[0]).toBeLessThan(markOrder);
  });

  it('单个窗口预计算失败仍继续其余窗口并保持 ok=true，但不写刷新标记（P2-5/P2-8 收口）', async () => {
    dbMocks.computeUniverseDeltas.mockImplementation(async (_date: string, window: string) => {
      if (window === 'weekly') throw new Error('cte failed');
      return [{ fullName: `top/${window}`, delta: 5, stars: 1 }];
    });

    const result = await refreshUniverse();

    expect(result.ok).toBe(true);
    expect(result.deltaRanks).toBe(2);
    expect(result.failedWindows).toEqual(['weekly']);
    expect(dbMocks.replaceDeltaRanks).toHaveBeenCalledTimes(2);
    // 任一窗口失败都不写标记也不清理：让同日后续触发重新完整覆盖，避免残缺榜单被去重跳过
    expect(dbMocks.markUniverseRefreshed).not.toHaveBeenCalled();
    expect(dbMocks.pruneDeltaRanks).not.toHaveBeenCalled();
    expect(dbMocks.pruneUniverseSnapshots).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
  });

  it('某窗口 replaceDeltaRanks 失败不写标记，同日重试后完整收敛并写入标记（P2-5/P2-8）', async () => {
    let failWeekly = true;
    dbMocks.replaceDeltaRanks.mockImplementation(async (_date: string, window: string) => {
      if (window === 'weekly' && failWeekly) {
        failWeekly = false;
        throw new Error('batch exploded');
      }
    });

    const first = await refreshUniverse();

    expect(first.ok).toBe(true);
    expect(first.failedWindows).toEqual(['weekly']);
    expect(dbMocks.replaceDeltaRanks).toHaveBeenCalledTimes(3);
    expect(dbMocks.markUniverseRefreshed).not.toHaveBeenCalled();

    // 标记仍为空 → 同日再次触发会重新走完整流程，三个窗口全部覆盖成功后才写标记
    const second = await refreshUniverse();

    expect(second).toEqual({
      ok: true,
      requested: UNIVERSE_PAGES_NO_TOKEN,
      fetched: 2,
      pages: 3,
      deltaRanks: 3,
    });
    expect(second.failedWindows).toBeUndefined();
    expect(dbMocks.replaceDeltaRanks).toHaveBeenCalledTimes(6);
    expect(dbMocks.markUniverseRefreshed).toHaveBeenCalledWith(today(), second);
  });

  it('清理失败只警告，不影响刷新结果与标记', async () => {
    dbMocks.pruneDeltaRanks.mockRejectedValue(new Error('prune failed'));
    dbMocks.pruneUniverseSnapshots.mockRejectedValue(new Error('prune snapshots failed'));

    const result = await refreshUniverse();

    expect(result.ok).toBe(true);
    expect(dbMocks.markUniverseRefreshed).toHaveBeenCalled();
  });

  it('三个窗口预计算全部失败时返回 ok=false、不写标记也不清理，允许同日重试（P2-8）', async () => {
    dbMocks.computeUniverseDeltas.mockRejectedValue(new Error('cte failed'));

    const result = await refreshUniverse();

    expect(result).toEqual({
      ok: false,
      requested: UNIVERSE_PAGES_NO_TOKEN,
      fetched: 2,
      pages: 3,
      deltaRanks: 0,
      error: '所有窗口增量预计算失败',
    });
    expect(dbMocks.replaceDeltaRanks).not.toHaveBeenCalled();
    expect(dbMocks.pruneDeltaRanks).not.toHaveBeenCalled();
    expect(dbMocks.pruneUniverseSnapshots).not.toHaveBeenCalled();
    expect(dbMocks.markUniverseRefreshed).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
  });
});

describe('refreshUniverse 失败降级', () => {
  it('抓取全部失败时返回 ok=false 与 error，不写库也不写标记', async () => {
    searchMocks.fetchTopStarsRepos.mockRejectedValue(new Error('search unavailable'));

    const result = await refreshUniverse();

    expect(result).toEqual({
      ok: false,
      requested: UNIVERSE_PAGES_NO_TOKEN,
      fetched: 0,
      pages: 0,
      deltaRanks: 0,
      error: 'search unavailable',
    });
    expect(dbMocks.upsertRepos).not.toHaveBeenCalled();
    expect(dbMocks.recordUniverseSnapshots).not.toHaveBeenCalled();
    expect(dbMocks.computeUniverseDeltas).not.toHaveBeenCalled();
    expect(dbMocks.markUniverseRefreshed).not.toHaveBeenCalled();
  });

  it('recordUniverseMembers 失败时返回 ok=false，不进入预计算也不写标记', async () => {
    dbMocks.recordUniverseMembers.mockRejectedValueOnce(new Error('members write failed'));

    const result = await refreshUniverse();

    expect(result.ok).toBe(false);
    expect(result.error).toBe('members write failed');
    expect(result.fetched).toBe(2);
    expect(dbMocks.computeUniverseDeltas).not.toHaveBeenCalled();
    expect(dbMocks.markUniverseRefreshed).not.toHaveBeenCalled();
  });

  it('写快照/元数据失败时返回 ok=false，且不进入预计算', async () => {
    dbMocks.upsertRepos.mockRejectedValue(new Error('d1 write failed'));

    const result = await refreshUniverse();

    expect(result.ok).toBe(false);
    expect(result.fetched).toBe(2);
    expect(result.error).toBe('d1 write failed');
    expect(dbMocks.recordUniverseSnapshots).not.toHaveBeenCalled();
    expect(dbMocks.computeUniverseDeltas).not.toHaveBeenCalled();
    expect(dbMocks.markUniverseRefreshed).not.toHaveBeenCalled();
  });
});
