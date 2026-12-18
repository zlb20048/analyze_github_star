import { describe, expect, it } from 'vitest';
import { shouldShowRankDelta } from './rank-column';

/**
 * 名次变化列展示条件的纯函数测试（P1-8 / P2-17）。
 *
 * 覆盖「后端显式声明优先」与「筛选/历史立即隐藏」两类关键规则，
 * 防止筛选后把 rankDelta=null 误渲染为「新上榜」。
 */
describe('shouldShowRankDelta', () => {
  const base = {
    isHistorical: false,
    hasActiveFilters: false,
    dimension: 'star-delta' as const,
    timeWindow: 'weekly' as const,
    rankDeltaAvailable: true,
  };

  it('实时、无筛选且服务端声明可用时展示', () => {
    expect(shouldShowRankDelta(base)).toBe(true);
  });

  it('任意筛选生效时即使服务端误报可用也隐藏（P1-8）', () => {
    expect(shouldShowRankDelta({ ...base, hasActiveFilters: true })).toBe(false);
  });

  it('服务端声明 rankDeltaAvailable=false 时隐藏，即使维度与窗口看似适用', () => {
    expect(shouldShowRankDelta({ ...base, rankDeltaAvailable: false })).toBe(false);
  });

  it('历史快照视图恒隐藏', () => {
    expect(shouldShowRankDelta({ ...base, isHistorical: true })).toBe(false);
  });

  it('旧服务端未返回该字段时回退到 star-delta + 非 all 判断', () => {
    expect(
      shouldShowRankDelta({ ...base, rankDeltaAvailable: undefined, timeWindow: 'monthly' }),
    ).toBe(true);
    expect(
      shouldShowRankDelta({ ...base, rankDeltaAvailable: undefined, timeWindow: 'all' }),
    ).toBe(false);
    expect(
      shouldShowRankDelta({
        ...base,
        rankDeltaAvailable: undefined,
        dimension: 'language',
      }),
    ).toBe(false);
  });
});

describe('shouldShowRankDelta 切换参数时的旧数据防护（P1-1 体验）', () => {
  const base = {
    isHistorical: false,
    hasActiveFilters: false,
    dimension: 'star-delta' as const,
    timeWindow: 'weekly' as const,
    rankDeltaAvailable: true,
  };

  it('切换到非 star-delta 维度或 all 窗口时，即使旧响应仍标记可用也隐藏', () => {
    expect(shouldShowRankDelta({ ...base, dimension: 'language' })).toBe(false);
    expect(shouldShowRankDelta({ ...base, dimension: 'new-repos' })).toBe(false);
    expect(shouldShowRankDelta({ ...base, timeWindow: 'all' })).toBe(false);
  });

  it('响应所属窗口或维度与当前请求不一致时隐藏（切换后新数据尚未返回）', () => {
    expect(
      shouldShowRankDelta({ ...base, responseWindow: 'daily', responseDimension: 'star-delta' }),
    ).toBe(false);
    expect(
      shouldShowRankDelta({ ...base, responseWindow: 'weekly', responseDimension: 'language' }),
    ).toBe(false);
    expect(
      shouldShowRankDelta({ ...base, responseWindow: 'weekly', responseDimension: 'star-delta' }),
    ).toBe(true);
  });
});
