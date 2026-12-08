/**
 * Cloudflare D1 驱动实现。
 *
 * 只在本模块里出现 Cloudflare 相关 import：上层 db/index.ts 与 service 层
 * 都不需要知道 SQL 跑在 D1 还是 SQLite 上。默认通过 driver.ts 的动态 import 加载，
 * 单测注入 SQLite 驱动时完全不会进入这里。
 *
 * 关键约定：
 * 1. 绑定对象随请求而来（每个请求的 env 都是新的对象），因此这里**不缓存** D1Database，
 *    每次执行都通过 getCloudflareContext() 现取，避免把上一个请求的绑定留在模块级变量里；
 * 2. D1 的 prepared statement 只接受位置参数（`?`）与 null，不接受 undefined，
 *    所以绑定值统一经过 normaliseParams 兜底；
 * 3. D1 没有 WAL/事务 API，原子性依赖 batch()。
 */

import type { DbDriver, DbStatement } from './driver';

/**
 * D1 绑定用到的最小类型子集。
 * 不直接引用 @cloudflare/workers-types：那个包只在 worker 侧有全局类型，
 * 在这里手写子集可以让 Node 环境（tsc、vitest）不需要额外类型依赖。
 */
interface D1PreparedLike {
  bind(...values: unknown[]): D1PreparedLike;
  all<T = unknown>(): Promise<{ results?: T[] }>;
  first<T = unknown>(): Promise<T | null>;
  run(): Promise<unknown>;
}

interface D1DatabaseLike {
  prepare(sql: string): D1PreparedLike;
  batch(statements: D1PreparedLike[]): Promise<unknown>;
}

/** 只声明本项目用到的绑定，其余绑定不作为依赖 */
interface PulseBindings {
  DB?: D1DatabaseLike;
}

/**
 * 把绑定参数标准化为 D1 可接受的值。
 *
 * undici 的 D1 客户端对 undefined 会直接抛错，而业务层某些字段（例如
 * description/license）在类型上是 `string | null`，实际传参时仍可能漏成 undefined，
 * 这里统一转成 null 与 SQLite 语义一致。
 */
function normaliseParams(params: unknown[] | undefined): unknown[] {
  if (!params || params.length === 0) return [];
  return params.map((value) => (value === undefined ? null : value));
}

/**
 * 取当前请求的 D1 绑定。
 *
 * 优先用同步版 getCloudflareContext()：它走 AsyncLocalStorage，在 API route、
 * server action、SSR 中都可用，开销最低。只有在上下文尚未建立时（极少数边界场景，
 * 例如在模块顶层就执行查询）才退回异步版，由适配器自行初始化上下文。
 */
async function resolveDatabase(): Promise<D1DatabaseLike> {
  const { getCloudflareContext } = await import('@opennextjs/cloudflare');

  let env: PulseBindings;
  try {
    env = getCloudflareContext().env as unknown as PulseBindings;
  } catch {
    env = (await getCloudflareContext({ async: true })).env as unknown as PulseBindings;
  }

  const database = env.DB;
  if (!database) {
    throw new Error(
      '未找到 D1 绑定 DB：请确认 wrangler.jsonc 中的 d1_databases 已配置，' +
        '本地开发需要在 next.config.ts 调用 initOpenNextCloudflareForDev()。',
    );
  }
  return database;
}

/** D1 驱动：每次操作现取绑定，其余与 SQLite 驱动行为一致 */
class D1Driver implements DbDriver {

  async all<T>(sql: string, params?: unknown[]): Promise<T[]> {
    const database = await resolveDatabase();
    const result = await database.prepare(sql).bind(...normaliseParams(params)).all<T>();
    return result.results ?? [];
  }

  async first<T>(sql: string, params?: unknown[]): Promise<T | null> {
    const database = await resolveDatabase();
    return database.prepare(sql).bind(...normaliseParams(params)).first<T>();
  }

  async run(sql: string, params?: unknown[]): Promise<void> {
    const database = await resolveDatabase();
    await database.prepare(sql).bind(...normaliseParams(params)).run();
  }

  async batch(statements: DbStatement[]): Promise<void> {
    if (statements.length === 0) return;
    const database = await resolveDatabase();
    // batch() 在 D1 内部以事务方式执行，等价于原来 better-sqlite3 的 transaction()
    await database.batch(
      statements.map((statement) => database.prepare(statement.sql).bind(...normaliseParams(statement.params))),
    );
  }
}

/** 创建 D1 驱动（driver.ts 通过动态 import 调用） */
export async function createD1Driver(): Promise<DbDriver> {
  // 先探一次绑定，让配置缺失在第一次访问时就暴露成清晰错误，而不是等到写库时才炸
  await resolveDatabase();
  return new D1Driver();
}
