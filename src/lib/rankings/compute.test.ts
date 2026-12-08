import { describe, expect, it } from 'vitest';
import type { RankedRepo, SnapshotPoint } from '../types';
import { daysAgo } from '../utils';
import {
  aggregateLanguages,
  aggregateOwners,
  aggregateTopics,
  computeDelta,
  matchesFilters,
  sortRanked,
} from './compute';

/**
 * 计算层单测：覆盖 tasks 3.1/3.3 的三个验证点——
 * 三种 deltaSource 场景、排序并列时的兜底规则、聚合与筛选的边界条件。
 * 全部为纯函数，不触碰数据库与网络。
 */

/** 构造快照点的便捷函数：只需指定日期与 star 数 */
function point(date: string, stars: number): SnapshotPoint {
  return { date, stars, forks: 0, issues: 0 };
}

/** 构造榜单条目的便捷函数，默认补齐排名字段 */
function repo(overrides: Partial<RankedRepo> & { fullName: string }): RankedRepo {
  const [owner, name] = overrides.fullName.split('/');
  return {
    owner,
    name,
    description: null,
    language: 'TypeScript',
    stars: 100,
    forks: 0,
    issues: 0,
    createdAt: null,
    pushedAt: null,
    license: null,
    topics: [],
    url: `https://github.com/${overrides.fullName}`,
    avatarUrl: '',
    delta: null,
    deltaSource: 'insufficient',
    trendRank: null,
    rankDelta: null,
    ...overrides,
  };
}

describe('computeDelta 的三种增量来源', () => {
  it('快照历史覆盖整个窗口时，用最新 star 减去窗口起点 star', () => {
    // weekly 需要最早快照不晚于 6 天前；再多给一天确保严格覆盖
    const history = [point(daysAgo(6), 900), point(daysAgo(3), 950), point(daysAgo(0), 1000)];
    const result = computeDelta(1000, history, 'weekly', 50);

    expect(result).toEqual({ delta: 100, source: 'snapshot' });
  });

  it('只覆盖一部分窗口时不得冒充快照增量，降级为 Trending 增量', () => {
    // 最早快照仅 2 天前，不能代表 7 天增量
    const history = [point(daysAgo(2), 900), point(daysAgo(0), 1000)];
    const result = computeDelta(1000, history, 'weekly', 42);

    expect(result).toEqual({ delta: 42, source: 'trending' });
  });

  it('既无覆盖窗口的快照、也无 Trending 增量时标记为数据不足', () => {
    expect(computeDelta(1000, [], 'weekly')).toEqual({ delta: null, source: 'insufficient' });
    // 单个快照点无法做差，同样视为数据不足
    expect(computeDelta(1000, [point(daysAgo(10), 900)], 'weekly')).toEqual({
      delta: null,
      source: 'insufficient',
    });
  });

  it('all 窗口不做增量计算，始终返回 insufficient', () => {
    const history = [point(daysAgo(30), 10), point(daysAgo(0), 1000)];
    expect(computeDelta(1000, history, 'all', 999)).toEqual({
      delta: null,
      source: 'insufficient',
    });
  });

  it('daily 窗口的覆盖阈值是「今天」，当天快照即可参与差值', () => {
    const history = [point(daysAgo(0), 100), point(daysAgo(0), 120)];
    expect(computeDelta(120, history, 'daily', 5)).toEqual({ delta: 20, source: 'snapshot' });
  });

  it('Trending 增量为 0 也属于有效数据，不应降级为 insufficient', () => {
    expect(computeDelta(1000, [], 'monthly', 0)).toEqual({ delta: 0, source: 'trending' });
  });

  it('Trending 增量解析失败（null）时走 insufficient，而不是被当作 0（P2-11 下游验证）', () => {
    expect(computeDelta(1000, [], 'monthly', null)).toEqual({ delta: null, source: 'insufficient' });
  });
});

describe('sortRanked 排序与并列兜底', () => {
  it('普通窗口按增量降序，缺失增量排在最后', () => {
    const items = [
      repo({ fullName: 'a/a', delta: 5 }),
      repo({ fullName: 'b/b', delta: null }),
      repo({ fullName: 'c/c', delta: 50 }),
    ];
    expect(sortRanked(items, 'weekly').map((item) => item.fullName)).toEqual([
      'c/c',
      'a/a',
      'b/b',
    ]);
  });

  it('增量并列时按 star 降序，star 也并列时按全名升序', () => {
    const items = [
      repo({ fullName: 'z/zeta', delta: 10, stars: 500 }),
      repo({ fullName: 'a/alpha', delta: 10, stars: 500 }),
      repo({ fullName: 'm/mid', delta: 10, stars: 900 }),
    ];
    expect(sortRanked(items, 'weekly').map((item) => item.fullName)).toEqual([
      'm/mid',
      'a/alpha',
      'z/zeta',
    ]);
  });

  it('多个缺失增量的条目之间依旧按 star 降序排列', () => {
    const items = [
      repo({ fullName: 'a/a', delta: null, stars: 10 }),
      repo({ fullName: 'b/b', delta: null, stars: 30 }),
      repo({ fullName: 'c/c', delta: null, stars: 20 }),
    ];
    expect(sortRanked(items, 'weekly').map((item) => item.fullName)).toEqual([
      'b/b',
      'c/c',
      'a/a',
    ]);
  });

  it('all 窗口只按 star 降序，忽略 delta', () => {
    const items = [
      repo({ fullName: 'a/a', stars: 100, delta: 999 }),
      repo({ fullName: 'b/b', stars: 300, delta: null }),
    ];
    expect(sortRanked(items, 'all').map((item) => item.fullName)).toEqual(['b/b', 'a/a']);
  });

  it('排序不会修改入参数组', () => {
    const items = [repo({ fullName: 'a/a', delta: 1 }), repo({ fullName: 'b/b', delta: 2 })];
    const sorted = sortRanked(items, 'weekly');
    expect(sorted).not.toBe(items);
    expect(items.map((item) => item.fullName)).toEqual(['a/a', 'b/b']);
  });
});

describe('聚合函数', () => {
  it('语言聚合把无主语言归入「其他」，并按增量降序', () => {
    const stats = aggregateLanguages([
      repo({ fullName: 'a/a', language: 'Go', delta: 5, stars: 100 }),
      repo({ fullName: 'b/b', language: 'Go', delta: 5, stars: 50 }),
      repo({ fullName: 'c/c', language: null, delta: 1, stars: 10 }),
    ]);

    expect(stats[0]).toEqual({ language: 'Go', count: 2, delta: 10, stars: 150 });
    expect(stats[1]).toEqual({ language: '其他', count: 1, delta: 1, stars: 10 });
  });

  it('owner 聚合统计仓库数与增量之和', () => {
    const stats = aggregateOwners([
      repo({ fullName: 'vercel/a', delta: 3, stars: 100 }),
      repo({ fullName: 'vercel/b', delta: null, stars: 200 }),
      repo({ fullName: 'facebook/c', delta: 100, stars: 10 }),
    ]);

    expect(stats).toEqual([
      { owner: 'facebook', count: 1, delta: 100, stars: 10 },
      { owner: 'vercel', count: 2, delta: 3, stars: 300 },
    ]);
  });

  it('topic 聚合按仓库计次，并截断到 24 个', () => {
    const repos = Array.from({ length: 30 }, (_, index) =>
      repo({ fullName: `o/r${index}`, topics: [`topic-${index}`], delta: index }),
    );
    const stats = aggregateTopics(repos);

    expect(stats).toHaveLength(24);
    // 计数都为 1，因此按 delta 降序，最高 delta 排第一
    expect(stats[0].topic).toBe('topic-29');
  });

  it('同一仓库的多个 topic 分别计数', () => {
    const stats = aggregateTopics([
      repo({ fullName: 'a/a', topics: ['ai', 'llm'], delta: 10 }),
      repo({ fullName: 'b/b', topics: ['ai'], delta: 5 }),
    ]);

    expect(stats).toEqual([
      { topic: 'ai', count: 2, delta: 15 },
      { topic: 'llm', count: 1, delta: 10 },
    ]);
  });
});

describe('matchesFilters 组合筛选', () => {
  const target = repo({
    fullName: 'Vercel/Next.js',
    language: 'TypeScript',
    topics: ['React', 'vercel'],
    description: 'The React Framework',
  });

  it('语言与 topic 比较忽略大小写', () => {
    expect(matchesFilters(target, { language: 'typescript', topic: 'react' })).toBe(true);
  });

  it('关键词同时匹配全名与描述，忽略大小写', () => {
    expect(matchesFilters(target, { keyword: 'next' })).toBe(true);
    expect(matchesFilters(target, { keyword: 'framework' })).toBe(true);
    expect(matchesFilters(target, { keyword: 'svelte' })).toBe(false);
  });

  it('多个筛选条件是 AND 关系，任一不满足即淘汰', () => {
    expect(matchesFilters(target, { language: 'Go', topic: 'react' })).toBe(false);
    expect(matchesFilters(target, { topic: 'react', keyword: 'svelte' })).toBe(false);
  });

  it('空筛选条件视为不筛选', () => {
    expect(matchesFilters(target, {})).toBe(true);
  });

  it('无主语言的仓库不会被语言筛选命中', () => {
    expect(matchesFilters(repo({ fullName: 'a/a', language: null }), { language: 'TypeScript' })).toBe(
      false,
    );
  });
});
