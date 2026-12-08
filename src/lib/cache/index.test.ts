import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * cache 层单测：mock 掉 SQLite 读写，聚焦验证两个并发/降级行为（P1-2）：
 * 1. 并发调用方在上游失败时必须拿到一致的 stale 降级结果，而不是部分 reject；
 * 2. 缓存持久化失败不应该影响返回值的新鲜度标记。
 */

const dbMocks = vi.hoisted(() => ({
  readHttpCache: vi.fn(),
  writeHttpCache: vi.fn(),
}));

vi.mock('../db', () => ({
  readHttpCache: dbMocks.readHttpCache,
  writeHttpCache: dbMocks.writeHttpCache,
}));

import { clearMemoryCache, withCache } from './index';

beforeEach(() => {
  clearMemoryCache();
  dbMocks.readHttpCache.mockReset().mockReturnValue(null);
  dbMocks.writeHttpCache.mockReset();
});

describe('withCache 并发去重 (P1-2)', () => {
  it('并发调用在上游失败时都能拿到同一份 stale 降级结果，而不是部分 reject', async () => {
    // 第一轮：先成功写入一份内存缓存，作为之后降级的素材
    let call = 0;
    const flaky = vi.fn(async () => {
      call += 1;
      if (call === 1) return { v: 'first' };
      throw new Error('upstream down');
    });

    const first = await withCache('k1', 10, flaky);
    expect(first).toEqual({ value: { v: 'first' }, stale: false, fetchedAt: first.fetchedAt });

    // 让内存条目过期，逼真实场景中的「上游失败只能靠旧数据兜底」
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 1000);

    // 并发发起多个请求，loader 对所有并发调用只应该被触发一次（去重）
    const results = await Promise.all([
      withCache('k1', 10, flaky),
      withCache('k1', 10, flaky),
      withCache('k1', 10, flaky),
    ]);

    vi.useRealTimers();

    // 所有并发调用方都应该拿到一致的降级结果，而不是某些 reject、某些拿到 stale 数据
    for (const r of results) {
      expect(r.stale).toBe(true);
      expect(r.value).toEqual({ v: 'first' });
    }
    // loader 在并发期间只应该被真正调用一次（第二次失败的那次），其余复用同一个 Promise
    expect(call).toBe(2);
  });

  it('上游失败且完全没有旧数据时才会向调用方抛出异常', async () => {
    const alwaysFail = vi.fn(async () => {
      throw new Error('network error');
    });
    await expect(withCache('k2', 10, alwaysFail)).rejects.toThrow('network error');
  });

  it('SQLite 写入失败只告警，不影响返回值也不把新鲜数据标记为 stale', async () => {
    dbMocks.writeHttpCache.mockImplementation(() => {
      throw new Error('disk full');
    });
    const loader = vi.fn(async () => ({ v: 'ok' }));

    const result = await withCache('k3', 1000, loader);

    expect(result.stale).toBe(false);
    expect(result.value).toEqual({ v: 'ok' });
  });
});
