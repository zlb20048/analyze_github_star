import { describe, expect, it } from 'vitest';
import { buildLanguageCatalogKey, buildLanguageCatalogSearch } from './language-catalog';

/**
 * 语言候选目录上下文纯函数单测（P2-12）。
 *
 * 缓存 key 必须至少含 window + date，并体现 topic/keyword 筛选上下文；
 * 请求查询串必须带齐上下文且绝不携带 language（目录不能被已选语言收窄）。
 */

describe('buildLanguageCatalogKey', () => {
  it('window 或 date 变化时生成不同 key', () => {
    const base = buildLanguageCatalogKey({ window: 'weekly', date: null });
    expect(buildLanguageCatalogKey({ window: 'daily', date: null })).not.toBe(base);
    expect(buildLanguageCatalogKey({ window: 'weekly', date: '2026-12-01' })).not.toBe(base);
    expect(buildLanguageCatalogKey({ window: 'weekly', date: '2026-12-02' })).not.toBe(
      buildLanguageCatalogKey({ window: 'weekly', date: '2026-12-01' }),
    );
  });

  it('topic/keyword 变化时生成不同 key', () => {
    const base = buildLanguageCatalogKey({ window: 'weekly', date: null });
    expect(buildLanguageCatalogKey({ window: 'weekly', date: null, topic: 'ai' })).not.toBe(base);
    expect(buildLanguageCatalogKey({ window: 'weekly', date: null, keyword: 'react' })).not.toBe(
      base,
    );
  });

  it('dimension 变化时生成不同 key，缺省与 star-delta 等价', () => {
    const base = buildLanguageCatalogKey({ window: 'weekly', date: null });
    expect(buildLanguageCatalogKey({ window: 'weekly', dimension: 'star-delta', date: null })).toBe(
      base,
    );
    expect(
      buildLanguageCatalogKey({ window: 'weekly', dimension: 'new-repos', date: null }),
    ).not.toBe(base);
  });

  it('空串与前后空白归一化后 key 相同', () => {
    expect(
      buildLanguageCatalogKey({ window: 'weekly', date: ' 2026-12-01 ', topic: ' ai ' }),
    ).toBe(
      buildLanguageCatalogKey({ window: 'weekly', date: '2026-12-01', topic: 'ai', keyword: '' }),
    );
  });

  it('topic/keyword 含分隔符时不会与其他上下文碰撞（JSON 元组编码）', () => {
    const a = buildLanguageCatalogKey({ window: 'weekly', topic: 'ai|ml', keyword: 'x' });
    const b = buildLanguageCatalogKey({ window: 'weekly', topic: 'ai', keyword: 'ml|x' });
    expect(a).not.toBe(b);
    expect(a).not.toBe(
      buildLanguageCatalogKey({ window: 'weekly', topic: 'ai', keyword: 'ml' }),
    );
  });

  it('纯空白 dimension 按默认 star-delta 处理', () => {
    expect(
      buildLanguageCatalogKey({ window: 'weekly', dimension: '   ' as never, date: null }),
    ).toBe(buildLanguageCatalogKey({ window: 'weekly', date: null }));
  });

  it('date 缺省与 null/空串等价', () => {
    expect(buildLanguageCatalogKey({ window: 'weekly' })).toBe(
      buildLanguageCatalogKey({ window: 'weekly', date: null }),
    );
    expect(buildLanguageCatalogKey({ window: 'weekly', date: '   ' })).toBe(
      buildLanguageCatalogKey({ window: 'weekly' }),
    );
  });
});

describe('buildLanguageCatalogSearch', () => {
  it('带齐 window/dimension/date/topic/keyword，且绝不包含 language', () => {
    const search = buildLanguageCatalogSearch({
      window: 'weekly',
      dimension: 'new-repos',
      date: '2026-12-01',
      topic: 'ai',
      keyword: 'agent',
    });
    const params = new URLSearchParams(search);

    expect(params.get('window')).toBe('weekly');
    expect(params.get('dimension')).toBe('new-repos');
    expect(params.get('date')).toBe('2026-12-01');
    expect(params.get('topic')).toBe('ai');
    expect(params.get('keyword')).toBe('agent');
    expect(params.has('language')).toBe(false);
  });

  it('实时视图与空筛选不附加多余参数，带空白值会裁剪', () => {
    const live = new URLSearchParams(
      buildLanguageCatalogSearch({ window: 'daily', date: null, topic: '  ', keyword: '' }),
    );
    expect(Array.from(live.keys())).toEqual(['window']);
    expect(live.get('window')).toBe('daily');

    const trimmed = new URLSearchParams(
      buildLanguageCatalogSearch({ window: 'monthly', date: ' 2026-11-11 ', topic: ' web ' }),
    );
    expect(trimmed.get('date')).toBe('2026-11-11');
    expect(trimmed.get('topic')).toBe('web');
    // 未显式指定维度时不附加 dimension，交由服务端默认 star-delta
    expect(trimmed.has('dimension')).toBe(false);
  });

  it('即使上下文对象被额外塞入 language 字段，查询串也绝不携带 language', () => {
    const search = buildLanguageCatalogSearch({
      window: 'weekly',
      topic: 'ai',
      language: 'TypeScript',
    } as never);
    const params = new URLSearchParams(search);
    expect(params.get('window')).toBe('weekly');
    expect(params.get('topic')).toBe('ai');
    expect(params.has('language')).toBe(false);
    expect(search).not.toContain('TypeScript');
  });
});
