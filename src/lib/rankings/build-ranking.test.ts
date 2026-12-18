import { describe, expect, it } from 'vitest';
import type { RankedRepo } from '../types';
import { buildRanking, needsRankDelta } from './build-ranking';

/**
 * 榜单构建层的纯函数测试。
 *
 * 这一层刻意不碰数据库与网络：所有用例只喂数组、断言结果，
 * 排名口径（排序字段、窗口内新建、名次变化、聚合基数、来源归纳）都能单独验证，
 * 不必像 service 测试那样 mock 整条 IO 链。
 */

/** 构造字段齐全的 RankedRepo，用例只覆盖关心的字段 */
function makeRepo(overrides: Partial<RankedRepo> = {}): RankedRepo {
  return {
    fullName: 'acme/repo',
    owner: 'acme',
    name: 'repo',
    description: null,
    language: 'TypeScript',
    stars: 1_000,
    forks: 100,
    issues: 10,
    createdAt: '2020-01-01T00:00:00Z',
    pushedAt: '2024-01-01T00:00:00Z',
    license: null,
    topics: [],
    url: 'https://github.com/acme/repo',
    avatarUrl: 'https://github.com/acme.png',
    delta: 50,
    deltaSource: 'snapshot',
    trendRank: null,
    rankDelta: null,
    ...overrides,
  };
}

/** 相对今天 n 天前的 ISO 时间，用于构造「窗口内新建」的仓库 */
function daysBefore(n: number): string {
  return new Date(Date.now() - n * 86_400_000).toISOString();
}

/** 构建入参的默认值，用例只覆盖关心的字段 */
function build(overrides: Partial<Parameters<typeof buildRanking>[0]> = {}) {
  return buildRanking({
    window: 'weekly',
    dimension: 'star-delta',
    limit: 20,
    filtered: [],
    hasAnyFilter: false,
    previousRanks: null,
    ...overrides,
  });
}

describe('needsRankDelta', () => {
  it('只有增量榜 + 非累计窗口 + 无筛选才需要名次变化', () => {
    expect(needsRankDelta('star-delta', 'weekly', false)).toBe(true);
    expect(needsRankDelta('star-delta', 'all', false)).toBe(false);
    expect(needsRankDelta('star-delta', 'weekly', true)).toBe(false);
    expect(needsRankDelta('new-repos', 'weekly', false)).toBe(false);
  });
});

describe('buildRanking 排序口径', () => {
  it('增量榜按增量降序，增量缺失的仓库排在最后', () => {
    const result = build({
      filtered: [
        makeRepo({ fullName: 'a/none', delta: null }),
        makeRepo({ fullName: 'b/top', delta: 300 }),
        makeRepo({ fullName: 'c/mid', delta: 120 }),
      ],
    });
    expect(result.items.map((item) => item.fullName)).toEqual(['b/top', 'c/mid', 'a/none']);
  });

  it('累计窗口改按当前 star 降序（没有增量语义）', () => {
    const result = build({
      window: 'all',
      filtered: [
        makeRepo({ fullName: 'a/small', stars: 500, delta: null }),
        makeRepo({ fullName: 'b/big', stars: 9_000, delta: null }),
      ],
    });
    expect(result.items.map((item) => item.fullName)).toEqual(['b/big', 'a/small']);
  });

  it('新星仓库维度只保留窗口内新建的仓库，并按 star 降序', () => {
    const result = build({
      dimension: 'new-repos',
      filtered: [
        makeRepo({ fullName: 'a/old', stars: 9_000, createdAt: daysBefore(40) }),
        makeRepo({ fullName: 'b/fresh-small', stars: 100, createdAt: daysBefore(1) }),
        makeRepo({ fullName: 'c/fresh-big', stars: 800, createdAt: daysBefore(2) }),
        makeRepo({ fullName: 'd/unknown', stars: 700, createdAt: null }),
      ],
    });
    expect(result.items.map((item) => item.fullName)).toEqual(['c/fresh-big', 'b/fresh-small']);
    expect(result.newRepos.map((item) => item.fullName)).toEqual(['c/fresh-big', 'b/fresh-small']);
    expect(result.totals.newRepos).toBe(2);
  });

  it('累计窗口没有「新建」语义，newRepos 恒为空', () => {
    const result = build({
      window: 'all',
      filtered: [makeRepo({ fullName: 'a/fresh', createdAt: daysBefore(1) })],
    });
    expect(result.newRepos).toEqual([]);
    expect(result.totals.newRepos).toBe(0);
  });

  it('new-repos 以 anchorDate 为锚点计算窗口下界（历史日期不随今天漂移，P1-3）', () => {
    const result = build({
      dimension: 'new-repos',
      window: 'weekly',
      anchorDate: '2026-01-10',
      filtered: [
        // 下界 2026-01-03，当天创建算窗口内（包含边界）
        makeRepo({ fullName: 'a/boundary', stars: 100, createdAt: '2026-01-03T00:00:00Z' }),
        // 差一秒早于下界，不算新建
        makeRepo({ fullName: 'b/just-before', stars: 900, createdAt: '2026-01-02T23:59:59Z' }),
        // 锚点之后但仍在窗口内
        makeRepo({ fullName: 'c/after-anchor', stars: 300, createdAt: '2026-01-09T12:00:00Z' }),
        // 早于历史锚点窗口下界 → 排除
        makeRepo({ fullName: 'd/old', stars: 500, createdAt: '2025-12-01T00:00:00Z' }),
      ],
    });
    expect(result.newRepos.map((item) => item.fullName)).toEqual(['c/after-anchor', 'a/boundary']);
  });

  it('new-repos 对 monthly 窗口按 30 天平移 anchorDate', () => {
    const result = build({
      dimension: 'new-repos',
      window: 'monthly',
      anchorDate: '2026-03-01',
      filtered: [
        // 2026-03-01 - 30 天 = 2026-01-30
        makeRepo({ fullName: 'a/in', stars: 100, createdAt: '2026-01-30T00:00:00Z' }),
        makeRepo({ fullName: 'b/out', stars: 900, createdAt: '2026-01-29T23:59:59Z' }),
      ],
    });
    expect(result.newRepos.map((item) => item.fullName)).toEqual(['a/in']);
  });
});

describe('buildRanking 分页与名次变化', () => {
  it('items 截断到 limit，total 保留全量结果数', () => {
    const filtered = Array.from({ length: 30 }, (_, index) =>
      makeRepo({ fullName: `o/r${index}`, delta: 100 - index }),
    );
    const result = build({ filtered, limit: 20 });
    expect(result.items).toHaveLength(20);
    expect(result.total).toBe(30);
  });

  it('提供历史名次时写入 rankDelta（正数表示名次上升），并声明 rankDeltaAvailable=true', () => {
    const result = build({
      filtered: [
        makeRepo({ fullName: 'a/first', delta: 300 }),
        makeRepo({ fullName: 'b/second', delta: 200 }),
        makeRepo({ fullName: 'c/new', delta: 100 }),
      ],
      previousRanks: new Map([
        ['a/first', 2], // 上次第 2、本次第 1 → +1
        ['b/second', 1], // 上次第 1、本次第 2 → -1
      ]),
    });
    expect(result.items.map((item) => item.rankDelta)).toEqual([1, -1, null]);
    expect(result.rankDeltaAvailable).toBe(true);
  });

  it('有筛选条件时不写 rankDelta，且 rankDeltaAvailable=false（P1-8 / P2-17）', () => {
    const result = build({
      hasAnyFilter: true,
      filtered: [makeRepo({ fullName: 'a/one', delta: 300 })],
      previousRanks: new Map([['a/one', 3]]),
    });
    expect(result.items[0].rankDelta).toBeNull();
    expect(result.rankDeltaAvailable).toBe(false);
  });

  it('未读取历史名次（历史视图等）或口径不适用时 rankDeltaAvailable=false', () => {
    // 历史视图/未传 previousRanks：即使维度与窗口看似适用，也不应把 null 当新上榜
    expect(build({ filtered: [makeRepo({ fullName: 'a/one' })], previousRanks: null }).rankDeltaAvailable).toBe(false);
    // 非 star-delta 维度
    expect(
      build({
        dimension: 'new-repos',
        filtered: [makeRepo({ fullName: 'a/one', createdAt: daysBefore(1) })],
        previousRanks: new Map([['a/one', 3]]),
      }).rankDeltaAvailable,
    ).toBe(false);
    // all 窗口
    expect(
      build({
        window: 'all',
        filtered: [makeRepo({ fullName: 'a/one' })],
        previousRanks: new Map([['a/one', 3]]),
      }).rankDeltaAvailable,
    ).toBe(false);
  });

  it('不修改传入的仓库对象（名次变化写在副本上）', () => {
    const repo = makeRepo({ fullName: 'a/one', delta: 300 });
    build({ filtered: [repo], previousRanks: new Map([['a/one', 5]]) });
    expect(repo.rankDelta).toBeNull();
  });
});

describe('buildRanking 聚合与来源归纳', () => {
  it('新星仓库维度的聚合只统计窗口内新建仓库', () => {
    const result = build({
      dimension: 'new-repos',
      filtered: [
        makeRepo({
          fullName: 'a/fresh',
          language: 'Rust',
          topics: ['ai'],
          createdAt: daysBefore(1),
        }),
        makeRepo({ fullName: 'b/old', language: 'Go', topics: ['web'], createdAt: daysBefore(40) }),
      ],
    });
    expect(result.languages.map((item) => item.language)).toEqual(['Rust']);
    expect(result.topics.map((item) => item.topic)).toEqual(['ai']);
  });

  it('其它维度的聚合覆盖整个筛选结果，不受分页影响', () => {
    const filtered = [
      makeRepo({ fullName: 'a/one', language: 'Go', delta: 10 }),
      makeRepo({ fullName: 'b/two', language: 'Rust', delta: 20 }),
    ];
    const result = build({ filtered, limit: 1 });
    expect(result.languages.map((item) => item.language).sort()).toEqual(['Go', 'Rust']);
  });

  it('增量来源计数只看当前页，占比最高者作为整体口径', () => {
    const result = build({
      filtered: [
        makeRepo({ fullName: 'a/one', deltaSource: 'snapshot' }),
        makeRepo({ fullName: 'b/two', deltaSource: 'snapshot' }),
        makeRepo({ fullName: 'c/three', deltaSource: 'trending' }),
      ],
    });
    expect(result.deltaSources).toEqual({ snapshot: 2, trending: 1, insufficient: 0 });
    expect(result.deltaSource).toBe('snapshot');
  });

  it('来源并列时优先快照口径（可信度最高）', () => {
    const result = build({
      filtered: [
        makeRepo({ fullName: 'a/one', deltaSource: 'trending' }),
        makeRepo({ fullName: 'b/two', deltaSource: 'insufficient' }),
      ],
    });
    expect(result.deltaSource).toBe('trending');
  });

  it('totals 汇总筛选后的全量结果，而不是当前页', () => {
    const result = build({
      limit: 1,
      filtered: [
        makeRepo({ fullName: 'a/one', stars: 100, delta: 10 }),
        makeRepo({ fullName: 'b/two', stars: 900, delta: 20 }),
      ],
    });
    expect(result.totals).toMatchObject({ repos: 2, stars: 1_000, delta: 30, languages: 1 });
  });
});
