import { describe, expect, it } from 'vitest';
import { deltaToneClass } from './delta-tone';

/**
 * 增量数值配色单测（P2-13）。
 * 与 RankDeltaBadge 保持一致：正数成功色、负数危险色、零中性色。
 */
describe('deltaToneClass', () => {
  it('正数使用成功色', () => {
    expect(deltaToneClass(1)).toBe('text-success');
    expect(deltaToneClass(999)).toBe('text-success');
  });

  it('负数使用危险色', () => {
    expect(deltaToneClass(-1)).toBe('text-danger');
    expect(deltaToneClass(-999)).toBe('text-danger');
  });

  it('零使用中性色', () => {
    expect(deltaToneClass(0)).toBe('text-faint');
  });

  it('极小的正负小数也按符号区分', () => {
    expect(deltaToneClass(0.0001)).toBe('text-success');
    expect(deltaToneClass(-0.0001)).toBe('text-danger');
  });
});
