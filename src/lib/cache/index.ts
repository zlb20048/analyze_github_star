import { readHttpCache, writeHttpCache } from '../db';
import type { CachedResult } from '../types';

/**
 * 两级缓存：进程内 Map（快）+ 数据库 http_cache 表（跨隔离实例/重启可用）。
 *
 * 在 Cloudflare Workers 上，进程内 Map 的生命周期只到当前 isolate，随时可能被回收；
 * 真正保证「重启后仍不重复打上游」的是 http_cache 表（本地为 D1/miniflare）。
 *
 * 关键设计：上游失败时返回「已过期但存在」的旧数据并标记 stale，
 * 让界面可以降级展示而不是直接报错。
 */

interface MemoryEntry {
  value: unknown;
  fetchedAt: string;
  expiresAt: number;
}

const memory = new Map<string, MemoryEntry>();
/**
 * 同一 key 的并发请求只打一次上游，避免缓存击穿。
 * 这里存的是「已经包含 stale 降级逻辑」的完整结果 Promise，
 * 而不是原始 loader Promise——否则并发等待方会在上游失败时直接 reject，
 * 拿不到第一个调用者已经取到的 SQLite/内存旧数据。
 */
const inflight = new Map<string, Promise<CachedResult<unknown>>>();

/** 清空进程内缓存（测试用） */
export function clearMemoryCache(): void {
  memory.clear();
  inflight.clear();
}

/**
 * 带 TTL 的读取：命中内存 → 命中 SQLite → 调用 loader。
 * @param key 缓存键，需包含所有影响结果的参数
 * @param ttlMs 有效期（毫秒）
 * @param loader 上游加载函数
 */
export async function withCache<T>(
  key: string,
  ttlMs: number,
  loader: () => Promise<T>,
): Promise<CachedResult<T>> {
  const now = Date.now();

  const mem = memory.get(key);
  if (mem && mem.expiresAt > now) {
    return { value: mem.value as T, stale: false, fetchedAt: mem.fetchedAt };
  }

  const persisted = await readHttpCache(key);
  const persistedFresh = persisted ? new Date(persisted.expiresAt).getTime() > now : false;
  if (persisted && persistedFresh) {
    const entry: MemoryEntry = {
      value: persisted.payload,
      fetchedAt: persisted.fetchedAt,
      expiresAt: new Date(persisted.expiresAt).getTime(),
    };
    memory.set(key, entry);
    return { value: entry.value as T, stale: false, fetchedAt: entry.fetchedAt };
  }

  // 并发去重：同一个 key 正在请求时复用同一个「完整结果」Promise。
  // 泛型在这里被擦除为 unknown，但调用方与该 key 的 loader 类型一致，可安全断言。
  const existing = inflight.get(key);
  if (existing) {
    return existing as Promise<CachedResult<T>>;
  }

  const task = (async (): Promise<CachedResult<T>> => {
    try {
      const value = await loader();
      const fetchedAt = new Date().toISOString();
      const entry: MemoryEntry = { value, fetchedAt, expiresAt: now + ttlMs };
      memory.set(key, entry);
      try {
        await writeHttpCache(key, value, ttlMs);
      } catch (cacheError) {
        // 持久化失败只影响跨进程复用，不影响本次返回值；
        // 更不能把它当成上游失败，否则会把新鲜数据误标为 stale。
        console.warn(`[cache] 写入持久缓存失败（key=${key}）：`, cacheError);
      }
      return { value, stale: false, fetchedAt };
    } catch (error) {
      // 降级：内存或 SQLite 中的旧数据优先于抛出错误。
      // 这段逻辑必须放在去重 Promise 内部，保证所有并发等待方拿到一致的 stale 结果。
      const fallback = memory.get(key) ?? (persisted
        ? { value: persisted.payload, fetchedAt: persisted.fetchedAt, expiresAt: 0 }
        : undefined);
      if (fallback) {
        return { value: fallback.value as T, stale: true, fetchedAt: fallback.fetchedAt };
      }
      throw error;
    }
  })();

  inflight.set(key, task);
  try {
    return await task;
  } finally {
    // 仅清理自己登记的条目，避免误删后续新一轮请求
    if (inflight.get(key) === task) inflight.delete(key);
  }
}
