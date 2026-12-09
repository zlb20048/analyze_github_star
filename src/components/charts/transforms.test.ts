import { describe, expect, it } from 'vitest';
import type { LanguageStat, RankedRepo, SnapshotPoint } from '../../lib/types';
import {
  STAR_BIN_BOUNDARIES,
  ageInYears,
  buildAgeScatter,
  buildMetricBars,
  buildLanguageSlices,
  buildRadarComparison,
  buildStarHistogram,
  buildTrendSeries,
  deltaTier,
  normalizeRadarRepo,
} from './transforms';

/** 构造一个字段齐全的 RankedRepo，测试只覆盖关心的字段 */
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

/** 构造语言统计 */
function makeLanguage(language: string, count: number, stars = count * 100): LanguageStat {
  return { language, count, stars, delta: count };
}

describe('ageInYears', () => {
  it('按 365.25 天/年计算年龄', () => {
    expect(ageInYears('2020-01-01T00:00:00Z', new Date('2025-01-01T00:00:00Z'))).toBeCloseTo(5, 1);
  });

  it('缺失、空串与非法日期返回 null', () => {
    expect(ageInYears(null)).toBeNull();
    expect(ageInYears(undefined)).toBeNull();
    expect(ageInYears('')).toBeNull();
    expect(ageInYears('not-a-date')).toBeNull();
  });

  it('未来日期按 0 处理，不产生负年龄', () => {
    expect(ageInYears('2030-01-01T00:00:00Z', new Date('2025-01-01T00:00:00Z'))).toBe(0);
  });
});

describe('buildMetricBars', () => {
  it('空数组返回空结果', () => {
    expect(buildMetricBars([])).toEqual({ entries: [], excluded: 0 });
  });

  it('排除 delta 为 null 的仓库并计数', () => {
    const repos = [
      makeRepo({ fullName: 'a/one', delta: 10 }),
      makeRepo({ fullName: 'b/two', delta: null }),
      makeRepo({ fullName: 'c/three', delta: 20 }),
    ];
    const result = buildMetricBars(repos);
    expect(result.entries.map((entry) => entry.fullName)).toEqual(['c/three', 'a/one']);
    expect(result.excluded).toBe(1);
  });

  it('按增量降序排序并截断到 limit', () => {
    const repos = [1, 5, 3, 2, 4].map((delta, index) =>
      makeRepo({ fullName: `o/r${index}`, delta }),
    );
    const result = buildMetricBars(repos, 3);
    expect(result.entries.map((entry) => entry.metricValue)).toEqual([5, 4, 3]);
  });

  it('0 与负增量使用最小可见长度并标记 nonPositive，但保留真实值', () => {
    const repos = [
      makeRepo({ fullName: 'a/max', delta: 100 }),
      makeRepo({ fullName: 'b/zero', delta: 0 }),
      makeRepo({ fullName: 'c/negative', delta: -20 }),
    ];
    const result = buildMetricBars(repos);
    const [max, zero, negative] = result.entries;
    expect(max.value).toBe(100);
    expect(max.nonPositive).toBe(false);
    // 最小可见长度 = 最大正增量 * 2%
    expect(zero.value).toBeCloseTo(2);
    expect(zero.metricValue).toBe(0);
    expect(zero.nonPositive).toBe(true);
    expect(negative.value).toBeCloseTo(2);
    expect(negative.metricValue).toBe(-20);
    expect(negative.nonPositive).toBe(true);
  });

  it('全部为非正增量时仍保证每条都有可见长度', () => {
    const repos = [
      makeRepo({ fullName: 'a/zero', delta: 0 }),
      makeRepo({ fullName: 'b/neg', delta: -5 }),
    ];
    const result = buildMetricBars(repos);
    expect(result.entries.every((entry) => entry.value > 0)).toBe(true);
    expect(result.entries.every((entry) => entry.nonPositive)).toBe(true);
  });

  it('stars 口径按 Star 总数降序，且不因 delta 为 null 排除任何仓库', () => {
    // 新星仓库来自 Search，通常没有增量记录；此时图表仍必须能画出来
    const repos = [
      makeRepo({ fullName: 'a/low', stars: 340, delta: null }),
      makeRepo({ fullName: 'b/high', stars: 9_800, delta: null }),
      makeRepo({ fullName: 'c/mid', stars: 1_200, delta: 12 }),
    ];
    const result = buildMetricBars(repos, 20, 'stars');
    expect(result.entries.map((entry) => entry.fullName)).toEqual(['b/high', 'c/mid', 'a/low']);
    expect(result.entries.map((entry) => entry.metricValue)).toEqual([9_800, 1_200, 340]);
    expect(result.excluded).toBe(0);
  });

  it('stars 口径下 0 star 仍给最小可见长度，但不标记为异常', () => {
    const repos = [
      makeRepo({ fullName: 'a/hot', stars: 1_000, delta: null }),
      makeRepo({ fullName: 'b/zero', stars: 0, delta: null }),
    ];
    const result = buildMetricBars(repos, 20, 'stars');
    const zero = result.entries[1];
    expect(zero.metricValue).toBe(0);
    expect(zero.value).toBeCloseTo(20);
    expect(zero.nonPositive).toBe(true);
  });
});

describe('buildLanguageSlices', () => {
  it('空数组返回空结果', () => {
    expect(buildLanguageSlices([])).toEqual({ slices: [], total: 0, merged: 0 });
  });

  it('分类不超过上限时原样保留，占比之和约为 100%', () => {
    const stats = [makeLanguage('TypeScript', 5), makeLanguage('Python', 3), makeLanguage('Go', 2)];
    const result = buildLanguageSlices(stats);
    expect(result.slices).toHaveLength(3);
    expect(result.total).toBe(10);
    expect(result.merged).toBe(0);
    const percentSum = result.slices.reduce((sum, slice) => sum + slice.percent, 0);
    expect(percentSum).toBeCloseTo(100, 0);
  });

  it('超过 8 种语言时保留前 7 并合并长尾为「其他」', () => {
    const stats = Array.from({ length: 12 }, (_, index) =>
      makeLanguage(`lang-${index}`, 12 - index),
    );
    const result = buildLanguageSlices(stats);
    expect(result.slices).toHaveLength(8);
    expect(result.merged).toBe(5);
    expect(result.slices.slice(0, 7).map((slice) => slice.name)).toEqual([
      'lang-0',
      'lang-1',
      'lang-2',
      'lang-3',
      'lang-4',
      'lang-5',
      'lang-6',
    ]);
    expect(result.slices[7].name).toBe('其他');
    // 长尾数量 5+4+3+2+1 = 15
    expect(result.slices[7].value).toBe(15);
    expect(result.slices.reduce((sum, slice) => sum + slice.value, 0)).toBe(result.total);
  });

  it('已有的「其他」与长尾合并，不会出现重复分类', () => {
    // 9 个具名语言 + 1 个原有「其他」= 10 个分类，应输出 8 个
    const stats = [
      ...Array.from({ length: 9 }, (_, index) => makeLanguage(`lang-${index}`, 20 - index)),
      makeLanguage('其他', 3),
    ];
    const result = buildLanguageSlices(stats);
    const others = result.slices.filter((slice) => slice.name === '其他');
    expect(others).toHaveLength(1);
    expect(result.slices).toHaveLength(8);
    // 长尾为 lang-7、lang-8 两类，各 13、12；加上原有 3
    expect(others[0].value).toBe(13 + 12 + 3);
    expect(result.merged).toBe(2);
  });

  it('忽略数量为 0 或非有限值的分类', () => {
    const stats = [
      makeLanguage('TypeScript', 5),
      makeLanguage('Empty', 0),
      makeLanguage('Broken', Number.NaN),
    ];
    const result = buildLanguageSlices(stats);
    expect(result.slices.map((slice) => slice.name)).toEqual(['TypeScript']);
    expect(result.total).toBe(5);
  });
});

describe('buildStarHistogram', () => {
  it('空数组返回全部为 0 的固定分箱', () => {
    const bins = buildStarHistogram([]);
    expect(bins).toHaveLength(STAR_BIN_BOUNDARIES.length);
    expect(bins.every((bin) => bin.count === 0)).toBe(true);
    expect(bins[0].label).toBe('0-100');
    expect(bins[bins.length - 1].label).toBe('100k+');
  });

  it('边界值归入右侧区间（左闭右开），最后一箱包含 100k 以上', () => {
    const stars = [0, 99, 100, 499, 500, 999, 1_000, 1_001, 5_000, 10_000, 50_000, 99_999, 100_000, 1_000_000];
    const bins = buildStarHistogram(stars.map((star) => makeRepo({ stars: star })));
    const counts = bins.map((bin) => bin.count);
    expect(counts).toEqual([2, 2, 2, 2, 1, 1, 2, 2]);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(stars.length);
  });

  it('负 star 与非法值归入第一箱，不丢失数据', () => {
    const bins = buildStarHistogram([
      makeRepo({ stars: -5 }),
      makeRepo({ stars: Number.NaN }),
    ]);
    expect(bins[0].count).toBe(2);
  });

  it('每个分箱的示例仓库数量受 sampleLimit 限制', () => {
    const repos = Array.from({ length: 5 }, (_, index) =>
      makeRepo({ fullName: `acme/r${index}`, stars: 50 }),
    );
    const bins = buildStarHistogram(repos, 2);
    expect(bins[0].count).toBe(5);
    expect(bins[0].samples).toEqual(['acme/r0', 'acme/r1']);
  });
});

describe('buildAgeScatter', () => {
  const now = new Date('2025-01-01T00:00:00Z');

  it('排除缺失与非法 createdAt 的仓库并计数', () => {
    const result = buildAgeScatter(
      [
        makeRepo({ fullName: 'ok/one', createdAt: '2020-01-01T00:00:00Z' }),
        makeRepo({ fullName: 'missing/two', createdAt: null }),
        makeRepo({ fullName: 'invalid/three', createdAt: 'yesterday' }),
        makeRepo({ fullName: 'empty/four', createdAt: '' }),
      ],
      now,
    );
    expect(result.points.map((point) => point.fullName)).toEqual(['ok/one']);
    expect(result.excluded).toBe(3);
  });

  it('年龄按年计算并保留两位小数', () => {
    const result = buildAgeScatter([makeRepo({ createdAt: '2020-01-01T00:00:00Z' })], now);
    expect(result.points[0].ageYears).toBeCloseTo(5, 1);
  });

  it('按增量阈值划分档位', () => {
    expect(deltaTier(1_000)).toBe('high');
    expect(deltaTier(999)).toBe('medium');
    expect(deltaTier(100)).toBe('medium');
    expect(deltaTier(99)).toBe('low');
    expect(deltaTier(1)).toBe('low');
    expect(deltaTier(0)).toBe('none');
    expect(deltaTier(-50)).toBe('none');
    expect(deltaTier(null)).toBe('none');
  });

  it('缺失 pushedAt 不影响散点，但缺失 createdAt 一定被排除', () => {
    const result = buildAgeScatter(
      [
        makeRepo({ fullName: 'a/one', pushedAt: null, createdAt: '2021-01-01T00:00:00Z' }),
        makeRepo({ fullName: 'b/two', createdAt: '2021-01-01T00:00:00Z' }),
      ],
      now,
    );
    expect(result.points).toHaveLength(2);
    expect(result.excluded).toBe(0);
  });

  it('空数组返回 0 排除', () => {
    expect(buildAgeScatter([], now)).toEqual({ points: [], excluded: 0 });
  });
});

describe('buildTrendSeries', () => {
  const point = (date: string, stars: number): SnapshotPoint => ({ date, stars, forks: 1, issues: 1 });

  it('空数组与单点都标记为历史不足', () => {
    expect(buildTrendSeries([]).hasEnough).toBe(false);
    expect(buildTrendSeries([point('2024-01-01', 100)]).hasEnough).toBe(false);
  });

  it('两个点即满足绘图条件，并按日期升序排列', () => {
    const result = buildTrendSeries([point('2024-01-03', 300), point('2024-01-01', 100)]);
    expect(result.hasEnough).toBe(true);
    expect(result.dates).toEqual(['2024-01-01', '2024-01-03']);
    expect(result.stars).toEqual([100, 300]);
  });

  it('同一天重复快照只保留最后一条', () => {
    const result = buildTrendSeries([point('2024-01-01', 100), point('2024-01-01', 120)]);
    expect(result.dates).toEqual(['2024-01-01']);
    expect(result.stars).toEqual([120]);
    expect(result.hasEnough).toBe(false);
  });

  it('过滤非法日期与非有限 star', () => {
    const result = buildTrendSeries([
      point('bad-date', 100),
      point('2024-01-01', Number.NaN),
      point('2024-01-02', 200),
    ]);
    expect(result.dates).toEqual(['2024-01-02']);
    expect(result.stars).toEqual([200]);
  });
});

describe('buildRadarComparison / normalizeRadarRepo', () => {
  const now = new Date('2025-01-01T00:00:00Z');

  it('空输入返回维度列表与空 series', () => {
    const result = buildRadarComparison([], now);
    expect(result.series).toEqual([]);
    expect(result.dimensions).toHaveLength(6);
  });

  it('单仓库也能得到 6 个 0-100 的分值', () => {
    const result = buildRadarComparison([makeRepo()], now);
    expect(result.series).toHaveLength(1);
    expect(result.series[0].values).toHaveLength(6);
    expect(result.series[0].values.every((value) => value >= 0 && value <= 100)).toBe(true);
    expect(result.series[0].name).toBe('acme/repo');
    expect(result.series[0].raw).toHaveLength(6);
    expect(result.series[0].rawText).toHaveLength(6);
  });

  it('两个仓库各自独立归一化，star 更多的仓库得分更高', () => {
    const result = buildRadarComparison(
      [
        makeRepo({ fullName: 'big/repo', stars: 100_000 }),
        makeRepo({ fullName: 'small/repo', stars: 1_000 }),
      ],
      now,
    );
    expect(result.series).toHaveLength(2);
    const [big, small] = result.series;
    expect(big.values[1]).toBeGreaterThan(small.values[1]);
    expect(big.values[0]).toBeGreaterThanOrEqual(0);
    expect(small.values[1]).toBeGreaterThan(0);
  });

  it('缺失 pushedAt / createdAt / delta 时对应维度记 0 分', () => {
    const result = normalizeRadarRepo(
      makeRepo({ pushedAt: null, createdAt: null, delta: null }),
      now,
    );
    expect(result.values[0]).toBe(0); // 窗口增量
    expect(result.values[3]).toBe(0); // 近期活跃度
    expect(result.values[5]).toBe(0); // 新鲜度
    expect(result.rawText[0]).toBe('数据不足');
    expect(result.rawText[3]).toBe('无推送记录');
    expect(result.rawText[5]).toBe('未知');
  });

  it('fork 比封顶 50%，避免异常比值拉爆维度', () => {
    const result = normalizeRadarRepo(makeRepo({ stars: 100, forks: 100 }), now);
    expect(result.raw[2]).toBe(1);
    expect(result.values[2]).toBe(100);
  });

  it('超过两个仓库时只保留前两个', () => {
    const result = buildRadarComparison(
      [makeRepo({ fullName: 'a/1' }), makeRepo({ fullName: 'b/2' }), makeRepo({ fullName: 'c/3' })],
      now,
    );
    expect(result.series.map((item) => item.name)).toEqual(['a/1', 'b/2']);
  });

  it('同一仓库的归一化结果与对比对象无关（固定基准）', () => {
    const repo = makeRepo({ fullName: 'stable/repo', stars: 5_000, delta: 300 });
    const alone = normalizeRadarRepo(repo, now);
    const withOther = buildRadarComparison([repo, makeRepo({ stars: 999_999 })], now);
    expect(withOther.series[0].values).toEqual(alone.values);
  });
});
