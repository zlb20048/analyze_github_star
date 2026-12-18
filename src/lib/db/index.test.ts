import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RepoRecord } from '../types';
import { setDbDriver, type DbDriver } from './driver';
import {
  computeUniverseDeltas,
  getDbStats,
  getDeltaRanksStats,
  getLatestDeltaRanks,
  getRankedSnapshotForDate,
  getRankAt,
  getSnapshotAt,
  getRanksAt,
  getRanksDates,
  getRepo,
  getRepos,
  getUniverseRefreshRecord,
  getUniverseRefreshedAt,
  markUniverseRefreshed,
  pruneDeltaRanks,
  pruneHttpCache,
  pruneUniverseSnapshots,
  readHttpCache,
  recordSnapshots,
  recordUniverseMembers,
  recordUniverseSnapshots,
  replaceDeltaRanks,
  resetHttpCachePruneThrottle,
  upsertRepos,
  writeHttpCache,
} from './index';
import { createSqliteDriver } from './sqlite-driver';

/**
 * db 层单测（真实 SQLite 内存库，不 mock）。
 *
 * 之所以不像 service.test.ts 那样 mock 掉数据库，是因为这里要验证的正是
 * `ON CONFLICT ... DO UPDATE SET` 的 COALESCE/CASE 行为本身（P0-1），
 * mock 掉反而测不到 bug。
 *
 * 迁移到 D1 后，业务代码默认走 Cloudflare 绑定；测试通过 setDbDriver 注入
 * better-sqlite3 驱动（同方言），因此既能跑真实 SQL，又不需要 workerd 运行时。
 */

let sqlite: ReturnType<typeof createSqliteDriver>;

beforeAll(() => {
  sqlite = createSqliteDriver(':memory:');
  setDbDriver(sqlite);
});

afterAll(() => {
  setDbDriver(null);
  sqlite.close();
});

/** 构造一条「元数据完整」的仓库记录，模拟 Search 来源 */
function makeFullRepo(overrides: Partial<RepoRecord> = {}): RepoRecord {
  return {
    fullName: 'octocat/hello-world',
    owner: 'octocat',
    name: 'hello-world',
    description: 'desc',
    language: 'TypeScript',
    stars: 100,
    forks: 10,
    issues: 5,
    createdAt: '2020-01-01T00:00:00Z',
    pushedAt: '2024-01-01T00:00:00Z',
    license: 'MIT',
    topics: ['foo', 'bar'],
    url: 'https://github.com/octocat/hello-world',
    avatarUrl: 'https://github.com/octocat.png?size=64',
    ...overrides,
  };
}

/** 构造一条「Trending 占位元数据」的仓库记录 */
function makeTrendingRepo(overrides: Partial<RepoRecord> = {}): RepoRecord {
  return makeFullRepo({
    createdAt: null,
    pushedAt: null,
    license: null,
    topics: [],
    issues: 0,
    ...overrides,
  });
}

describe('upsertRepos partial 语义 (P0-1)', () => {
  it('partial=true 时，Trending 的占位值不会覆盖已有的真实元数据，可确定字段照常覆盖', async () => {
    await upsertRepos([makeFullRepo({ fullName: 'octocat/a' })]);
    await upsertRepos(
      [makeTrendingRepo({ fullName: 'octocat/a', stars: 150, forks: 20, language: 'Go', description: '新描述' })],
      { partial: true },
    );

    const row = await getRepo('octocat/a');
    expect(row?.createdAt).toBe('2020-01-01T00:00:00Z');
    expect(row?.pushedAt).toBe('2024-01-01T00:00:00Z');
    expect(row?.license).toBe('MIT');
    expect(row?.topics).toEqual(['foo', 'bar']);
    expect(row?.issues).toBe(5);
    // stars/forks/language/description 任何时候都能从页面确定，应当照常覆盖
    expect(row?.stars).toBe(150);
    expect(row?.forks).toBe(20);
    expect(row?.language).toBe('Go');
    expect(row?.description).toBe('新描述');
  });

  it('partial=true 时，真正的新值仍能覆盖旧的占位值（不是永久锁死）', async () => {
    await upsertRepos([makeTrendingRepo({ fullName: 'octocat/b' })], { partial: true });
    await upsertRepos(
      [
        makeTrendingRepo({
          fullName: 'octocat/b',
          createdAt: '2021-05-05T00:00:00Z',
          license: 'Apache-2.0',
          topics: ['x'],
          issues: 9,
        }),
      ],
      { partial: true },
    );

    const row = await getRepo('octocat/b');
    expect(row?.createdAt).toBe('2021-05-05T00:00:00Z');
    expect(row?.license).toBe('Apache-2.0');
    expect(row?.topics).toEqual(['x']);
    expect(row?.issues).toBe(9);
  });

  it('不传 options（默认全量）时整行覆盖，包括占位值 —— 回归验证 Search 全量写入路径未被破坏', async () => {
    await upsertRepos([makeFullRepo({ fullName: 'octocat/c' })]);
    await upsertRepos([makeTrendingRepo({ fullName: 'octocat/c' })]);

    const row = await getRepo('octocat/c');
    expect(row?.createdAt).toBeNull();
    expect(row?.topics).toEqual([]);
    expect(row?.issues).toBe(0);
  });

  it('首次写入（无旧行）时 partial=true 也能正常落盘为占位值', async () => {
    await upsertRepos([makeTrendingRepo({ fullName: 'octocat/d' })], { partial: true });
    const row = await getRepo('octocat/d');
    expect(row?.createdAt).toBeNull();
    expect(row?.topics).toEqual([]);
    expect(row?.stars).toBe(100);
  });

  it('partial=true 时 description/language 为空串或 null 不覆盖已有真实值（P2-4）', async () => {
    await upsertRepos([
      makeFullRepo({
        fullName: 'octocat/e',
        description: '真实描述',
        language: 'TypeScript',
      }),
    ]);

    await upsertRepos(
      [
        makeTrendingRepo({
          fullName: 'octocat/e',
          description: '',
          language: null,
          stars: 321,
        }),
      ],
      { partial: true },
    );

    const row = await getRepo('octocat/e');
    expect(row?.description).toBe('真实描述');
    expect(row?.language).toBe('TypeScript');
    // 页面能确定的 star 仍然更新
    expect(row?.stars).toBe(321);
  });

  it('partial=true 时新的非空 description/language 仍会覆盖旧值', async () => {
    await upsertRepos([
      makeFullRepo({ fullName: 'octocat/f', description: '旧描述', language: 'Go' }),
    ]);
    await upsertRepos(
      [
        makeTrendingRepo({
          fullName: 'octocat/f',
          description: '新描述',
          language: 'Rust',
        }),
      ],
      { partial: true },
    );

    const row = await getRepo('octocat/f');
    expect(row?.description).toBe('新描述');
    expect(row?.language).toBe('Rust');
  });
});

describe('http_cache 维护', () => {
  const DAY = 24 * 60 * 60 * 1000;

  it('pruneHttpCache 只清理保留期外过期的行，刚过期与仍有效的行都保留', async () => {
    // 三条：8 天前过期（应删）、1 小时前过期（保留期内的 stale 兜底）、仍有效
    await writeHttpCache('prune:ancient', { v: 1 }, -8 * DAY);
    await writeHttpCache('prune:recent', { v: 2 }, -60 * 60 * 1000);
    await writeHttpCache('prune:live', { v: 3 }, DAY);

    await pruneHttpCache();

    expect(await readHttpCache('prune:ancient')).toBeNull();
    expect(await readHttpCache('prune:recent')).not.toBeNull();
    expect(await readHttpCache('prune:live')).not.toBeNull();
  });

  it('pruneHttpCache(0) 清理所有已过期行，有效行不受影响', async () => {
    await writeHttpCache('prune:expired', { v: 4 }, -1000);
    await writeHttpCache('prune:fresh', { v: 5 }, DAY);

    await pruneHttpCache(0);

    expect(await readHttpCache('prune:expired')).toBeNull();
    expect(await readHttpCache('prune:fresh')).not.toBeNull();
  });

  it('getDbStats 统计行数并按 expires_at 区分有效/过期缓存', async () => {
    // 两个清理用例可能已经把过期行删光，这里自己造一条，保证断言与用例顺序无关
    await writeHttpCache('stats:expired', { v: 0 }, -1000);
    await writeHttpCache('stats:live', { v: 1 }, DAY);

    const stats = await getDbStats();

    // 上面的用例已写入仓库记录，这里只断言「不为 0」以保持用例独立
    expect(stats.repos).toBeGreaterThan(0);
    expect(stats.cacheLive).toBeGreaterThan(0);
    expect(stats.cacheExpired).toBeGreaterThan(0);
    expect(stats.lastSnapshotDate).toBeNull();
  });

  it('writeHttpCache 写路径按节流自动清理过期超过保留期的行，保留期内过期行不删', async () => {
    // 重置节流状态，保证本次第一次写入一定触发自动清理
    resetHttpCachePruneThrottle();

    // 8 天前过期的行：写入后自动清理（保留期 7 天）立刻将其删除
    await writeHttpCache('auto:ancient', { v: 1 }, -8 * DAY);
    expect(await readHttpCache('auto:ancient')).toBeNull();

    // 同一小时内再次写入不会重复触发清理：过期 8 天的行先保留（留给显式 Cron 清理）
    await writeHttpCache('auto:ancient-throttled', { v: 2 }, -8 * DAY);
    expect(await readHttpCache('auto:ancient-throttled')).not.toBeNull();

    // 刚过期但在 7 天保留期内的行必须保留，用于上游失败时 stale 兜底
    await writeHttpCache('auto:recent', { v: 3 }, -60 * 60 * 1000);
    expect(await readHttpCache('auto:recent')).not.toBeNull();
  });

  it('超过一小时节流间隔后再次写入会重新触发自动清理', async () => {
    const base = Date.parse('2026-01-01T00:00:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(base);
    try {
      resetHttpCachePruneThrottle();
      // 第一次写入触发清理（节流窗口开始）
      await writeHttpCache('auto:hour-start', { v: 1 }, 60_000);
      // 同一小时内写入的 8 天前过期行会被节流保留
      await writeHttpCache('auto:throttled', { v: 2 }, -8 * DAY);
      expect(await readHttpCache('auto:throttled')).not.toBeNull();

      // 超过 1 小时后再次写入，重新触发清理并删除上一条过期行
      vi.setSystemTime(base + 60 * 60 * 1000 + 1);
      await writeHttpCache('auto:hour-next', { v: 3 }, 60_000);
      expect(await readHttpCache('auto:throttled')).toBeNull();
    } finally {
      vi.useRealTimers();
      resetHttpCachePruneThrottle();
    }
  });

  it('自动清理失败只告警，不影响本次缓存写入成功', async () => {
    resetHttpCachePruneThrottle();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // 包装真实 SQLite 驱动：只让清理语句失败，其余读写照常执行
    const failingDriver: DbDriver = {
      all: (sql, params) => sqlite.all(sql, params),
      first: (sql, params) => sqlite.first(sql, params),
      batch: (statements) => sqlite.batch(statements),
      run: async (sql, params) => {
        if (sql.includes('DELETE FROM http_cache')) {
          throw new Error('delete failed');
        }
        return sqlite.run(sql, params);
      },
    };
    setDbDriver(failingDriver);
    let warned = false;
    try {
      await writeHttpCache('auto:fail', { v: 4 }, 60_000);
      warned = warn.mock.calls.some(([message]) => String(message).includes('自动清理'));
      expect(await readHttpCache('auto:fail')).not.toBeNull();
    } finally {
      setDbDriver(sqlite);
      resetHttpCachePruneThrottle();
      warn.mockRestore();
    }
    expect(warned).toBe(true);
  });
});

describe('历史快照读取', () => {
  it('空库时 getRanksDates 返回空数组', async () => {
    expect(await getRanksDates()).toEqual([]);
  });

  it('getRankedSnapshotForDate 只取指定窗口/日期，按名次升序并映射为 camelCase', async () => {
    await upsertRepos([
      makeFullRepo({ fullName: 'hist/alpha', owner: 'hist', name: 'alpha' }),
      makeFullRepo({ fullName: 'hist/beta', owner: 'hist', name: 'beta' }),
    ]);
    // 目标数据：weekly + 2026-03-01
    await recordSnapshots('2026-03-01', 'weekly', [
      { fullName: 'hist/alpha', stars: 200, forks: 30, issues: 40, rank: 1 },
      { fullName: 'hist/beta', stars: 100, forks: 20, issues: 10, rank: 2 },
    ]);
    // 干扰数据：其他窗口、其他日期，不能混入结果
    await recordSnapshots('2026-03-01', 'daily', [
      { fullName: 'hist/daily-only', stars: 999, forks: 9, issues: 9, rank: 1 },
    ]);
    await recordSnapshots('2026-03-02', 'weekly', [
      { fullName: 'hist/next-day', stars: 888, forks: 8, issues: 8, rank: 1 },
    ]);

    const rows = await getRankedSnapshotForDate('weekly', '2026-03-01');

    expect(rows).toEqual([
      { fullName: 'hist/alpha', rank: 1, stars: 200, forks: 30, issues: 40 },
      { fullName: 'hist/beta', rank: 2, stars: 100, forks: 20, issues: 10 },
    ]);
  });

  it('getRanksDates 去重后按日期降序返回，并遵守 limit', async () => {
    // 前置用例已写入 2026-03-01（weekly + daily）与 2026-03-02（weekly）
    expect(await getRanksDates()).toEqual(['2026-03-02', '2026-03-01']);
    expect(await getRanksDates(1)).toEqual(['2026-03-02']);
    expect(await getRanksDates(0)).toEqual([]);
    expect(await getRanksDates(-5)).toEqual([]);
  });

  it('getRepos 批量读取、去重并解析 topics JSON；未知仓库不出现', async () => {
    await upsertRepos([
      makeFullRepo({
        fullName: 'batch/one',
        owner: 'batch',
        name: 'one',
        topics: ['alpha', 'beta'],
      }),
      makeFullRepo({
        fullName: 'batch/two',
        owner: 'batch',
        name: 'two',
        topics: [],
      }),
    ]);

    const repos = await getRepos(['batch/one', 'batch/two', 'batch/one', '']);

    expect(repos).toHaveLength(2);
    const one = repos.find((repo) => repo.fullName === 'batch/one');
    expect(one?.topics).toEqual(['alpha', 'beta']);
    expect(one?.owner).toBe('batch');
    expect(one?.url).toBe('https://github.com/batch/one');
    expect(await getRepos(['batch/missing'])).toEqual([]);
    expect(await getRepos([])).toEqual([]);
  });
});

/** 相对今天（UTC）偏移若干天的日期，避免把「保留期」测试绑死在某个固定日期上 */
function utcOffset(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

describe('delta_ranks 预计算与保留', () => {
  it('replaceDeltaRanks 同一 (date, window) 先删后写，重算不会叠加旧行', async () => {
    const window = 'test-overwrite';
    await replaceDeltaRanks('2031-05-01', window, [
      { fullName: 'u/one', delta: 100, stars: 10_000 },
      { fullName: 'u/two', delta: 50, stars: 9_000 },
    ]);
    await replaceDeltaRanks('2031-05-01', window, [
      { fullName: 'u/two', delta: 80, stars: 9_100 },
    ]);

    const latest = await getLatestDeltaRanks(window, 10);
    expect(latest.date).toBe('2031-05-01');
    expect(latest.rows).toEqual([{ fullName: 'u/two', delta: 80, stars: 9_100 }]);
  });

  it('getLatestDeltaRanks 取 MAX(date)，按 delta 降序、全名升序，并支持 limit', async () => {
    const window = 'test-order';
    await replaceDeltaRanks('2031-05-01', window, [
      { fullName: 'u/old', delta: 999, stars: 1 },
    ]);
    await replaceDeltaRanks('2031-05-02', window, [
      { fullName: 'u/b', delta: 10, stars: 1 },
      { fullName: 'u/a', delta: 10, stars: 1 },
      { fullName: 'u/c', delta: 30, stars: 1 },
    ]);

    const latest = await getLatestDeltaRanks(window, 2);
    expect(latest.date).toBe('2031-05-02');
    expect(latest.rows).toEqual([
      { fullName: 'u/c', delta: 30, stars: 1 },
      { fullName: 'u/a', delta: 10, stars: 1 },
    ]);
    // 未知窗口不应伪造日期
    expect(await getLatestDeltaRanks('test-missing', 10)).toEqual({ date: null, rows: [] });
  });

  it('computeUniverseDeltas 只保留覆盖窗口、今天仍在池中且正增量的仓库', async () => {
    const date = '2032-03-20';
    // weekly 窗口：基准日必须在 [date-7, date-6]
    await recordUniverseSnapshots(date, [
      // 完整覆盖 7 天，正增量 → 入选
      { fullName: 'ud/covered', stars: 1_500, forks: 1, issues: 1 },
      // 只有 3 天前，窗口覆盖不足 → 排除
      { fullName: 'ud/short', stars: 1_300, forks: 1, issues: 1 },
      // 基准日早于窗口起点，不能拿来冒充 7 天 → 排除
      { fullName: 'ud/stale-base', stars: 1_200, forks: 1, issues: 1 },
      // 零增量 → 排除
      { fullName: 'ud/flat', stars: 1_000, forks: 1, issues: 1 },
    ]);
    await recordUniverseSnapshots('2032-03-13', [
      { fullName: 'ud/covered', stars: 1_000, forks: 1, issues: 1 },
      { fullName: 'ud/flat', stars: 1_000, forks: 1, issues: 1 },
    ]);
    await recordUniverseSnapshots('2032-03-17', [
      { fullName: 'ud/short', stars: 1_000, forks: 1, issues: 1 },
    ]);
    await recordUniverseSnapshots('2032-03-12', [
      { fullName: 'ud/stale-base', stars: 1_000, forks: 1, issues: 1 },
    ]);
    // 昨天还在、今天已掉出追踪池：没有 date 当天快照 → 排除
    await recordUniverseSnapshots('2032-03-19', [
      { fullName: 'ud/dropped', stars: 5_000, forks: 1, issues: 1 },
    ]);

    const rows = await computeUniverseDeltas(date, 'weekly', 7, 200);
    expect(rows).toEqual([{ fullName: 'ud/covered', delta: 500, stars: 1_500 }]);
  });

  it('computeUniverseDeltas 按 delta 降序并在 limit 处截断', async () => {
    const date = '2032-04-10';
    const names = ['ud/low', 'ud/high', 'ud/mid'];
    const deltas = [10, 300, 100];
    await recordUniverseSnapshots(
      date,
      names.map((fullName, index) => ({
        fullName,
        stars: 10_000 + deltas[index],
        forks: 0,
        issues: 0,
      })),
    );
    await recordUniverseSnapshots(
      '2032-04-03',
      names.map((fullName) => ({ fullName, stars: 10_000, forks: 0, issues: 0 })),
    );

    const rows = await computeUniverseDeltas(date, 'weekly', 7, 2);
    expect(rows.map((row) => row.fullName)).toEqual(['ud/high', 'ud/mid']);
    expect(rows.map((row) => row.delta)).toEqual([300, 100]);
  });

  it('replaceDeltaRanks 批次中途失败时记录日志并抛错，同一窗口重跑可完整收敛（P2-5）', async () => {
    const date = '2034-02-01';
    const window = 'test-replace-failure';
    const rows = Array.from({ length: 60 }, (_, index) => ({
      fullName: `fail/r${index}`,
      delta: 100 - index,
      stars: 1_000,
    }));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    let failSecondBatch = true;
    const failingDriver: DbDriver = {
      all: (sql, params) => sqlite.all(sql, params),
      first: (sql, params) => sqlite.first(sql, params),
      run: (sql, params) => sqlite.run(sql, params),
      batch: async (statements) => {
        // 第二批 INSERT（11 条）模拟 D1 批处理失败；DELETE + 前 49 条已经生效
        if (
          failSecondBatch &&
          statements.some((statement) => statement.sql.includes('INSERT INTO delta_ranks')) &&
          statements.length < 50
        ) {
          failSecondBatch = false;
          throw new Error('batch exploded');
        }
        await sqlite.batch(statements);
      },
    };
    setDbDriver(failingDriver);
    try {
      await expect(replaceDeltaRanks(date, window, rows)).rejects.toThrow('batch exploded');

      const logged = errorLog.mock.calls.map(([message]) => String(message)).join('\n');
      expect(logged).toContain(`date=${date}`);
      expect(logged).toContain(`window=${window}`);
      expect(logged).toContain(`rows=${rows.length}`);

      const partial = await getLatestDeltaRanks(window, 100);
      expect(partial.date).toBe(date);
      expect(partial.rows.length).toBeGreaterThan(0);
      expect(partial.rows.length).toBeLessThan(rows.length);

      // 同日窗口重试先删后写，完整覆盖残留的部分行
      await replaceDeltaRanks(date, window, [
        { fullName: 'fail/retry-a', delta: 5, stars: 10 },
        { fullName: 'fail/retry-b', delta: 3, stars: 9 },
      ]);
      const retried = await getLatestDeltaRanks(window, 100);
      expect(retried.rows).toEqual([
        { fullName: 'fail/retry-a', delta: 5, stars: 10 },
        { fullName: 'fail/retry-b', delta: 3, stars: 9 },
      ]);
    } finally {
      setDbDriver(sqlite);
      errorLog.mockRestore();
    }
  });

  it('pruneDeltaRanks 删除保留期之前的行，保留期内与新数据不受影响', async () => {
    const window = 'test-prune';
    await replaceDeltaRanks(utcOffset(-20), window, [
      { fullName: 'u/old', delta: 1, stars: 1 },
    ]);
    await replaceDeltaRanks(utcOffset(-2), window, [
      { fullName: 'u/new', delta: 2, stars: 2 },
    ]);

    const removed = await pruneDeltaRanks(14);

    expect(removed).toBeGreaterThanOrEqual(1);
    const latest = await getLatestDeltaRanks(window, 10);
    expect(latest.rows).toEqual([{ fullName: 'u/new', delta: 2, stars: 2 }]);
    const stats = await getDeltaRanksStats();
    expect(stats.rows).toBeGreaterThanOrEqual(1);
    // 同一内存库被整个文件共享，其他用例可能写入更晚的日期，这里只断言「有最新日期」
    expect(stats.latestDate).not.toBeNull();
  });

  it('pruneUniverseSnapshots 按历史成员清理过期快照，不碰候选池仓库', async () => {
    const oldDate = utcOffset(-200);
    await recordUniverseSnapshots(oldDate, [
      { fullName: 'pu/old', stars: 1, forks: 0, issues: 0 },
      { fullName: 'pu/candidate', stars: 1, forks: 0, issues: 0 },
    ]);
    await recordUniverseSnapshots(utcOffset(-10), [
      { fullName: 'pu/old', stars: 2, forks: 0, issues: 0 },
      { fullName: 'pu/fresh', stars: 3, forks: 0, issues: 0 },
    ]);
    // old 曾在历史追踪池出现（即便后来掉出名单也要能被清理），fresh 当天仍在
    await recordUniverseMembers(oldDate, ['pu/old']);
    await recordUniverseMembers(utcOffset(-10), ['pu/fresh']);

    const removed = await pruneUniverseSnapshots(120);

    expect(removed).toBe(1);
    // old 只剩 10 天前那条；candidate 不在成员表中，200 天前的快照保留
    expect(await getSnapshotAt('pu/old', oldDate)).toBeNull();
    expect(await getSnapshotAt('pu/old', utcOffset(-10))).not.toBeNull();
    expect(await getSnapshotAt('pu/fresh', utcOffset(-10))).not.toBeNull();
    expect(await getSnapshotAt('pu/candidate', oldDate)).not.toBeNull();
  });

  it('pruneUniverseSnapshots 保留同日进入 ranks 的候选池快照', async () => {
    const oldDate = utcOffset(-210);
    await recordUniverseSnapshots(oldDate, [
      { fullName: 'pu/ranked', stars: 10, forks: 1, issues: 1 },
    ]);
    await recordSnapshots(oldDate, 'daily', [
      { fullName: 'pu/ranked', stars: 10, forks: 1, issues: 1, rank: 1 },
    ]);
    await recordUniverseMembers(oldDate, ['pu/ranked']);

    await pruneUniverseSnapshots(120);

    // 同日有 ranks 名次的快照是历史榜单基础数据，不能被追踪池保留策略误删
    expect(await getSnapshotAt('pu/ranked', oldDate)).not.toBeNull();
    expect(await getRankAt('pu/ranked', 'daily', oldDate)).toBe(1);
  });

  it('recordUniverseMembers 同日重复写入幂等，并支持历史成员清理', async () => {
    await recordUniverseMembers('2033-05-01', ['um/a', 'um/b', 'um/a']);
    await recordUniverseMembers('2033-05-02', ['um/a']);

    // 通过清理验证：两成员均存在且无重复主键错误
    await expect(recordUniverseMembers('2033-05-03', ['um/a'])).resolves.toBeUndefined();
  });

  it('recordUniverseMembers 重复出现时更新 last_seen_date，并忽略空名单与空名', async () => {
    await recordUniverseMembers('2034-01-01', ['um/seen', 'um/seen', '']);
    await recordUniverseMembers('2034-01-05', ['um/seen']);
    await expect(recordUniverseMembers('2034-01-06', [])).resolves.toBeUndefined();

    const row = await sqlite.first<{ last_seen_date: string }>(
      'SELECT last_seen_date FROM universe_members WHERE full_name = ?',
      ['um/seen'],
    );
    expect(row?.last_seen_date).toBe('2034-01-05');
    // 空名被过滤，不能写入成员表
    expect(
      await sqlite.first('SELECT 1 AS present FROM universe_members WHERE full_name = ?', ['']),
    ).toBeNull();
  });

  it('pruneUniverseSnapshots 清理过期成员记录，同时保留最近出现的成员', async () => {
    const oldDate = utcOffset(-200);
    const recentDate = utcOffset(-10);
    await recordUniverseSnapshots(oldDate, [
      { fullName: 'pm/expired', stars: 1, forks: 0, issues: 0 },
      { fullName: 'pm/active', stars: 1, forks: 0, issues: 0 },
    ]);
    await recordUniverseMembers(oldDate, ['pm/expired', 'pm/active']);
    // active 最近再次出现：ON CONFLICT 必须刷新 last_seen_date，否则会被误删
    await recordUniverseMembers(recentDate, ['pm/active']);

    await pruneUniverseSnapshots(120);

    // 两个成员的过期快照都按历史成员清理
    expect(await getSnapshotAt('pm/expired', oldDate)).toBeNull();
    expect(await getSnapshotAt('pm/active', oldDate)).toBeNull();
    // expired 的 last_seen_date 早于 cutoff 被移除；active 保留最近出现日期
    expect(
      await sqlite.first('SELECT 1 AS present FROM universe_members WHERE full_name = ?', [
        'pm/expired',
      ]),
    ).toBeNull();
    const active = await sqlite.first<{ last_seen_date: string }>(
      'SELECT last_seen_date FROM universe_members WHERE full_name = ?',
      ['pm/active'],
    );
    expect(active?.last_seen_date).toBe(recentDate);
  });

  it('pruneUniverseSnapshots 的 ranks 保护只针对同一天，其他日期名次不阻止清理', async () => {
    const oldDate = utcOffset(-220);
    const otherDate = utcOffset(-219);
    await recordUniverseSnapshots(oldDate, [
      { fullName: 'pr/other-day', stars: 1, forks: 0, issues: 0 },
    ]);
    await recordSnapshots(otherDate, 'daily', [
      { fullName: 'pr/other-day', stars: 1, forks: 0, issues: 0, rank: 1 },
    ]);
    await recordUniverseMembers(oldDate, ['pr/other-day']);

    await pruneUniverseSnapshots(120);

    expect(await getSnapshotAt('pr/other-day', oldDate)).toBeNull();
    expect(await getRankAt('pr/other-day', 'daily', otherDate)).toBe(1);
  });
});

describe('recordSnapshots 同日重跑替换 ranks（P1-2）', () => {
  it('同日同窗口重跑条目减少时，旧 ranks 行被清除且其他窗口/日期不受影响', async () => {
    const date = '2033-04-01';
    // 干扰数据：同一天另一个窗口、另一天的同窗口，重跑后都必须保留
    await recordSnapshots(date, 'daily', [
      { fullName: 'rr/daily-only', stars: 10, forks: 1, issues: 1, rank: 1 },
    ]);
    await recordSnapshots('2033-03-31', 'weekly', [
      { fullName: 'rr/prev-day', stars: 20, forks: 2, issues: 2, rank: 1 },
    ]);

    // 第一次写入 3 条 weekly 名次
    await recordSnapshots(date, 'weekly', [
      { fullName: 'rr/alpha', stars: 300, forks: 30, issues: 3, rank: 1 },
      { fullName: 'rr/beta', stars: 200, forks: 20, issues: 2, rank: 2 },
      { fullName: 'rr/gamma', stars: 100, forks: 10, issues: 1, rank: 3 },
    ]);

    // 同日重跑只剩 1 条（同时更新其 star 数值）
    await recordSnapshots(date, 'weekly', [
      { fullName: 'rr/beta', stars: 250, forks: 25, issues: 5, rank: 1 },
    ]);

    const rows = await getRankedSnapshotForDate('weekly', date);
    expect(rows).toEqual([
      { fullName: 'rr/beta', rank: 1, stars: 250, forks: 25, issues: 5 },
    ]);
    // 被移除的旧仓库不再有新名次（snapshots 行仍保留，但 ranks 行已删除）
    expect(await getRankAt('rr/alpha', 'weekly', date)).toBeNull();
    expect((await getRanksAt('weekly', date)).size).toBe(1);
    // 其他窗口、其他日期不受影响
    expect((await getRanksAt('daily', date)).get('rr/daily-only')).toBe(1);
    expect((await getRanksAt('weekly', '2033-03-31')).get('rr/prev-day')).toBe(1);
  });

  it('同日同窗口重跑为空榜单时清空旧 ranks，且不删除 snapshots 历史', async () => {
    const date = '2033-04-02';
    await recordSnapshots(date, 'weekly', [
      { fullName: 'rr/only', stars: 500, forks: 50, issues: 5, rank: 1 },
    ]);

    await recordSnapshots(date, 'weekly', []);

    expect(await getRanksAt('weekly', date)).toEqual(new Map());
    expect(await getRankedSnapshotForDate('weekly', date)).toEqual([]);
    // snapshots 是跨窗口共享的当日事实，重跑 ranks 不能删除它
    expect(await getSnapshotAt('rr/only', date)).toEqual({
      date,
      stars: 500,
      forks: 50,
      issues: 5,
    });
  });
});

describe('追踪池刷新标记', () => {
  it('markUniverseRefreshed 幂等覆盖，getUniverseRefreshedAt 读回最新日期', async () => {
    expect(await getUniverseRefreshedAt()).toBeNull();

    await markUniverseRefreshed('2031-06-01');
    expect(await getUniverseRefreshedAt()).toBe('2031-06-01');

    await markUniverseRefreshed('2031-06-02');
    expect(await getUniverseRefreshedAt()).toBe('2031-06-02');
  });

  it('markUniverseRefreshed 会保存摘要，供同日去重原样返回（P2-8）', async () => {
    const summary = { ok: true, requested: 10, fetched: 300, pages: 3, deltaRanks: 42 };
    await markUniverseRefreshed('2031-06-03', summary);

    const record = await getUniverseRefreshRecord();
    expect(record?.date).toBe('2031-06-03');
    expect(record?.result).toEqual(summary);
  });

  it('兼容旧标记（只有 date 没有 result）与损坏摘要', async () => {
    await writeHttpCache('universe:refresh:v1', { date: '2031-06-04' }, 60_000);
    const legacy = await getUniverseRefreshRecord();
    expect(legacy?.date).toBe('2031-06-04');
    expect(legacy?.result).toBeUndefined();

    await writeHttpCache(
      'universe:refresh:v1',
      { date: '2031-06-05', result: { ok: true, requested: 'oops' } },
      60_000,
    );
    const corrupted = await getUniverseRefreshRecord();
    expect(corrupted?.date).toBe('2031-06-05');
    expect(corrupted?.result).toBeUndefined();
  });
});
