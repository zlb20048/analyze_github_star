import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Toolbar, type ToolbarProps } from './Toolbar';

/**
 * Toolbar 历史窗口禁用状态单测（P1-4）。
 *
 * 不依赖 DOM/Testing Library：Toolbar 本身无 hooks，直接用 react-dom/server
 * 输出静态 HTML，验证历史模式下「全部」按钮的 disabled/aria-disabled/title
 * 以及当前窗口 aria-pressed，确保键盘与读屏也能获得「不支持 all」的语义。
 */

// ThemeToggle 内部使用 next-themes；测试只关心窗口按钮，提供最小 mock 即可
vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }),
}));

/** 构造 Toolbar 必需 props，测试只覆盖关注的字段 */
function makeProps(overrides: Partial<ToolbarProps> = {}): ToolbarProps {
  return {
    window: 'weekly',
    dimension: 'star-delta',
    stale: false,
    loading: false,
    snapshotting: false,
    onWindowChange: vi.fn(),
    onDimensionChange: vi.fn(),
    onRefresh: vi.fn(),
    onSnapshot: vi.fn(),
    availableDates: ['2026-12-09'],
    historicalDate: null,
    onSelectDate: vi.fn(),
    ...overrides,
  };
}

/** 从静态 HTML 中取出指定文案按钮的完整标签 */
function buttonMarkup(html: string, label: string): string {
  const match = html.match(new RegExp(`<button[^>]*>${label}</button>`));
  if (!match) throw new Error(`未找到按钮：${label}`);
  return match[0];
}

describe('Toolbar 历史模式窗口禁用（P1-4）', () => {
  it('历史视图禁用「全部」并带 aria-disabled 与原因 title，其余窗口仍可用', () => {
    const html = renderToStaticMarkup(
      createElement(Toolbar, makeProps({ historicalDate: '2026-12-09' })),
    );

    const allButton = buttonMarkup(html, '全部');
    expect(allButton).toContain('disabled=""');
    expect(allButton).toContain('aria-disabled="true"');
    expect(allButton).toContain('title="历史快照不支持「全部时间」窗口"');
    // 当前生效窗口仍标记 aria-pressed=true
    expect(buttonMarkup(html, '本周')).toContain('aria-pressed="true"');
    // 其余三个历史支持的窗口不应被禁用
    for (const label of ['今日', '本周', '本月']) {
      const markup = buttonMarkup(html, label);
      expect(markup).not.toContain('disabled=""');
      expect(markup).not.toContain('aria-disabled="true"');
    }
  });

  it('实时视图不禁用「全部」，也不渲染历史原因 title', () => {
    const html = renderToStaticMarkup(
      createElement(Toolbar, makeProps({ historicalDate: null, window: 'all' })),
    );

    const allButton = buttonMarkup(html, '全部');
    expect(allButton).not.toContain('disabled=""');
    expect(allButton).not.toContain('aria-disabled="true"');
    expect(allButton).not.toContain('title="历史快照不支持「全部时间」窗口"');
    expect(allButton).toContain('aria-pressed="true"');
  });

  it('历史视图下其他窗口正常保留禁用判断只针对 all，不误伤当前窗口按钮', () => {
    const html = renderToStaticMarkup(
      createElement(Toolbar, makeProps({ historicalDate: '2026-12-09', window: 'daily' })),
    );

    expect(buttonMarkup(html, '今日')).toContain('aria-pressed="true"');
    expect(buttonMarkup(html, '今日')).not.toContain('disabled=""');
    expect(buttonMarkup(html, '全部')).toContain('disabled=""');
  });
});
