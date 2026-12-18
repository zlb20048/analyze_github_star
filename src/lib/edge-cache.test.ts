import { describe, expect, it, vi } from 'vitest';
import { EDGE_CACHE_HEADER, withEdgeCache, type EdgeCache } from './edge-cache';

/**
 * 边缘缓存封装单测。
 *
 * 缓存实现注入假对象，不依赖 workerd 运行时（本地 Node 测试环境没有 `caches` 全局）。
 * 关注三件事：命中是否短路、只缓存 200、读写失败是否影响主流程。
 */

/** 内存版 Cache API，行为与 Cloudflare 的 `caches.default` 对齐 */
function createFakeCache(): EdgeCache & { store: Map<string, Response> } {
  const store = new Map<string, Response>();
  return {
    store,
    async match(request: Request) {
      return store.get(request.url)?.clone();
    },
    async put(request: Request, response: Response) {
      // 真实 Cache API 会消费 body，这里存 clone 以便多次读取
      store.set(request.url, response.clone());
    },
  };
}

/** 构造一个返回 200 JSON 的响应 */
function okResponse(payload: unknown = { items: [] }): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('withEdgeCache', () => {
  it('未命中时执行回源，写入缓存并返回 MISS 标记与缓存头', async () => {
    const cache = createFakeCache();
    const request = new Request('https://pulse.test/api/rankings?window=weekly');
    const handler = vi.fn(async () => okResponse({ value: 1 }));

    const response = await withEdgeCache(request, 30, handler, cache);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(response.headers.get(EDGE_CACHE_HEADER)).toBe('MISS');
    expect(response.headers.get('cache-control')).toContain('s-maxage=30');
    expect(await response.json()).toEqual({ value: 1 });
    // put 是后台动作，给它一个事件循环机会落地
    await Promise.resolve();
    expect(cache.store.size).toBe(1);
  });

  it('命中时直接返回缓存内容，不再执行回源', async () => {
    const cache = createFakeCache();
    const request = new Request('https://pulse.test/api/rankings?window=daily');
    const first = await withEdgeCache(request, 30, async () => okResponse({ value: 'cached' }), cache);
    await first.text();

    const handler = vi.fn(async () => okResponse({ value: 'fresh' }));
    const second = await withEdgeCache(request, 30, handler, cache);

    expect(handler).not.toHaveBeenCalled();
    expect(second.headers.get(EDGE_CACHE_HEADER)).toBe('HIT');
    expect(await second.json()).toEqual({ value: 'cached' });
  });

  it('非 200 响应不写入缓存 —— 避免把一次上游抖动放大成整段 TTL 的故障', async () => {
    const cache = createFakeCache();
    const request = new Request('https://pulse.test/api/rankings?window=weekly');
    const response = await withEdgeCache(
      request,
      30,
      async () => new Response('boom', { status: 500 }),
      cache,
    );

    expect(response.status).toBe(500);
    await Promise.resolve();
    expect(cache.store.size).toBe(0);
  });

  it('缓存读抛出异常时降级为直接回源', async () => {
    const broken: EdgeCache = {
      match: async () => {
        throw new Error('cache down');
      },
      put: async () => {},
    };
    const handler = vi.fn(async () => okResponse({ value: 'ok' }));

    const response = await withEdgeCache(
      new Request('https://pulse.test/api/rankings'),
      30,
      handler,
      broken,
    );

    expect(handler).toHaveBeenCalledTimes(1);
    expect(await response.json()).toEqual({ value: 'ok' });
  });

  it('运行时没有 caches 全局（本地 Node）时完全跳过缓存', async () => {
    const handler = vi.fn(async () => okResponse({ value: 'node' }));
    const response = await withEdgeCache(new Request('https://pulse.test/api/rankings'), 30, handler, null);

    expect(handler).toHaveBeenCalledTimes(1);
    // 没有缓存层就不该改写 Cache-Control，保持原有响应
    expect(response.headers.get(EDGE_CACHE_HEADER)).toBeNull();
  });

  it('未提供 waitUntil 时等待 cache.put 完成再返回，避免响应返回后后台写入丢失（P2-3）', async () => {
    let putCompleted = false;
    const cache: EdgeCache = {
      match: async () => undefined,
      put: async () => {
        // 人为让出两个微任务：若 withEdgeCache 不 await put，返回时这里仍是 false
        await Promise.resolve();
        await Promise.resolve();
        putCompleted = true;
      },
    };
    const request = new Request('https://pulse.test/api/rankings?await=1');

    const response = await withEdgeCache(request, 30, async () => okResponse(), cache);

    expect(response.status).toBe(200);
    expect(putCompleted).toBe(true);
  });

  it('注入 waitUntil 时把写入任务交给运行时托管，不阻塞响应返回', async () => {
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const cache: EdgeCache = {
      match: async () => undefined,
      put: async (_request, response) => {
        await putGate;
        // 确认交给 waitUntil 的 response 在延迟后仍可读，不会被提前消费
        expect(await response.json()).toEqual({ value: 1 });
      },
    };
    const waitUntil = vi.fn();
    const request = new Request('https://pulse.test/api/rankings?waituntil=1');

    const response = await withEdgeCache(
      request,
      30,
      async () => okResponse({ value: 1 }),
      cache,
      waitUntil,
    );

    expect(response.status).toBe(200);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    const task = waitUntil.mock.calls[0][0] as Promise<unknown>;
    releasePut();
    await expect(task).resolves.toBeUndefined();
  });

  it('cache.put 失败时记录带 URL 的警告日志，但仍返回正常 200 响应（P2-3）', async () => {
    const cache: EdgeCache = {
      match: async () => undefined,
      put: async () => {
        throw new Error('disk full');
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const request = new Request('https://pulse.test/api/rankings?putfail=1');

    try {
      const response = await withEdgeCache(request, 30, async () => okResponse({ value: 'ok' }), cache);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ value: 'ok' });
      const message = warn.mock.calls.map(([arg]) => String(arg)).join('\n');
      expect(message).toContain('[edge-cache] 写入缓存失败');
      expect(message).toContain(request.url);
    } finally {
      warn.mockRestore();
    }
  });
});
