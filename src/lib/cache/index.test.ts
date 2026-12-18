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

import {
  MEMORY_CACHE_MAX_ENTRIES,
  clearMemoryCache,
  getMemoryCacheSize,
  withCache,
} from './index';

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

describe('withCache 内存缓存 LRU 与 TTL 上限（P1-6b）', () => {
  it('超过最大条目数时按 LRU 淘汰最久未使用条目，命中会刷新顺序', async () => {
    dbMocks.readHttpCache.mockResolvedValue(null);
    const loader = vi.fn(async (key: string) => ({ key }));

    // 写满上限：k0 是最久未使用的条目
    for (let i = 0; i < MEMORY_CACHE_MAX_ENTRIES; i += 1) {
      await withCache(`lru:${i}`, 60_000, () => loader(`lru:${i}`));
    }
    expect(getMemoryCacheSize()).toBe(MEMORY_CACHE_MAX_ENTRIES);

    // 命中 k0 应把它刷新为最近使用
    await withCache('lru:0', 60_000, () => loader('lru:0'));
    const callsAfterHit = loader.mock.calls.length;

    // 再写入一个新 key：应淘汰当前最久未使用的 lru:1 而不是 lru:0
    await withCache('lru:new', 60_000, () => loader('lru:new'));
    expect(getMemoryCacheSize()).toBe(MEMORY_CACHE_MAX_ENTRIES);
    expect(loader.mock.calls.length).toBe(callsAfterHit + 1);

    // lru:0 仍在缓存：直接命中，不再调用 loader
    await withCache('lru:0', 60_000, () => loader('lru:0'));
    expect(loader.mock.calls.length).toBe(callsAfterHit + 1);

    // lru:1 已被淘汰：需要重新走 loader
    await withCache('lru:1', 60_000, () => loader('lru:1'));
    expect(loader.mock.calls.length).toBe(callsAfterHit + 2);
  });

  it('读取到过期条目时从容量中淘汰，但仍能作为本次上游失败的 stale 兜底', async () => {
    const loader = vi
      .fn()
      .mockResolvedValueOnce({ v: 'old' })
      .mockRejectedValueOnce(new Error('upstream down'));

    await withCache('ttl:read', 10, loader);
    expect(getMemoryCacheSize()).toBe(1);

    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 1000);
    const stale = await withCache('ttl:read', 10, loader);
    vi.useRealTimers();

    expect(stale.stale).toBe(true);
    expect(stale.value).toEqual({ v: 'old' });
    // 过期条目已被淘汰，不再占用缓存容量
    expect(getMemoryCacheSize()).toBe(0);
  });

  it('写入新条目时清理已过期条目，避免过期项挤占有效容量', async () => {
    const base = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(base);

    await withCache('ttl:expired', 10, async () => ({ v: 1 }));
    vi.setSystemTime(base + 1000);
    await withCache('ttl:fresh', 60_000, async () => ({ v: 2 }));

    vi.useRealTimers();

    expect(getMemoryCacheSize()).toBe(1);
    // 过期条目已被清理，重新读取会触发 loader 而不是持续占用容量
    const loader = vi.fn(async () => ({ v: 3 }));
    await withCache('ttl:expired', 60_000, loader);
    expect(loader).toHaveBeenCalledTimes(1);
  });
});
