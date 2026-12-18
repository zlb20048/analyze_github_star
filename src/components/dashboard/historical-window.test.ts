import { describe, expect, it } from 'vitest';
import {
  HISTORICAL_FALLBACK_WINDOW,
  isHistoricalAllUnsupportedError,
  isWindowSupportedForHistorical,
  resolveWindowForView,
} from './historical-window';

/**
 * 历史快照窗口解析纯函数测试（P1-4）。
 *
 * 覆盖「实时 all 原样保留」「历史 all 回退 weekly」「支持窗口判定」与
 * 「服务端历史 all 400 文案识别」，防止深链 date+all 把页面带进 400/空快照。
 */
describe('isWindowSupportedForHistorical', () => {
  it('历史视图支持 daily/weekly/monthly，不支持 all', () => {
    expect(isWindowSupportedForHistorical('daily')).toBe(true);
    expect(isWindowSupportedForHistorical('weekly')).toBe(true);
    expect(isWindowSupportedForHistorical('monthly')).toBe(true);
    expect(isWindowSupportedForHistorical('all')).toBe(false);
  });
});

describe('resolveWindowForView', () => {
  it('实时视图的 all 窗口原样保留，不触发纠正', () => {
    expect(resolveWindowForView({ requestedWindow: 'all', isHistorical: false })).toEqual({
      window: 'all',
      correctedFromHistoricalAll: false,
    });
  });

  it('历史视图的受支持窗口原样保留', () => {
    for (const window of ['daily', 'weekly', 'monthly'] as const) {
      expect(resolveWindowForView({ requestedWindow: window, isHistorical: true })).toEqual({
        window,
        correctedFromHistoricalAll: false,
      });
    }
  });

  it('历史视图请求 all 时回退到 weekly 并标记已纠正', () => {
    expect(resolveWindowForView({ requestedWindow: 'all', isHistorical: true })).toEqual({
      window: HISTORICAL_FALLBACK_WINDOW,
      correctedFromHistoricalAll: true,
    });
    expect(HISTORICAL_FALLBACK_WINDOW).toBe('weekly');
  });
});

describe('isHistoricalAllUnsupportedError', () => {
  it('识别 400 + 历史快照不支持全部时间的文案', () => {
    expect(
      isHistoricalAllUnsupportedError(
        400,
        '历史快照不支持「全部时间（all）」窗口，请选择 daily、weekly 或 monthly',
      ),
    ).toBe(true);
  });

  it('404 无快照、其他 400 或 5xx 不误判为历史 all 错误', () => {
    expect(isHistoricalAllUnsupportedError(404, '该日期没有快照')).toBe(false);
    expect(isHistoricalAllUnsupportedError(400, '非法 window "quarterly"')).toBe(false);
    expect(isHistoricalAllUnsupportedError(500, '历史快照不支持「全部时间」')).toBe(false);
    expect(isHistoricalAllUnsupportedError(400, undefined)).toBe(false);
  });

  it('400 文案只命中任一关键词或状态缺失时不识别，避免误吞普通错误', () => {
    expect(isHistoricalAllUnsupportedError(400, '历史快照不支持')).toBe(false);
    expect(isHistoricalAllUnsupportedError(400, '全部时间')).toBe(false);
    expect(isHistoricalAllUnsupportedError(400, '')).toBe(false);
    expect(isHistoricalAllUnsupportedError(undefined, '历史快照不支持「全部时间」')).toBe(false);
  });
});
