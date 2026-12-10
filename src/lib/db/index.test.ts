import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RepoRecord } from '../types';
import { setDbDriver } from './driver';
import {
  getDbStats,
  getRankedSnapshotForDate,
  getRanksDates,
  getRepo,
  getRepos,
  pruneHttpCache,
  readHttpCache,
  recordSnapshots,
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
