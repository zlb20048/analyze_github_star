/**
 * Cloudflare 边缘缓存（Cache API）薄封装。
 *
 * 为什么需要这一层：很多人的直觉是「给响应加 `Cache-Control: s-maxage` 就会被边缘缓存」，
 * 但在 Workers 里不成立——Worker 直接返回的 Response 不会进入 Cloudflare 的站点缓存，
 * 想复用必须显式调用 `caches.default`。榜单接口的输出来自 D1 + 上游缓存，
 * 同一组查询参数在几十秒内结果几乎不变，放到边缘可以省掉重复的 D1 读取与 CPU 时间。
 *
 * 设计约束：
 * - 只在存在 `caches.default` 的运行时生效（生产 Workers / wrangler preview）；
 *   本地 `next dev`（纯 Node）下退化为直接执行，避免开发时看到缓存假象；
 * - 只缓存 200 响应：把 4xx/5xx 也缓存住会把一次抖动放大成整段 TTL 的故障；
 * - 写缓存失败只告警不影响响应：缓存是加速手段，不是正确性依赖。
 */

/** Cache API 的最小接口；抽成接口是为了单测能注入假缓存 */
export interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

/** 默认边缘存活时间（秒）：对用户几乎无感，又能吃掉短时间内的重复访问 */
export const DEFAULT_EDGE_TTL_SECONDS = 30;

/**
 * 历史榜单的边缘存活时间（秒）。
 *
 * 历史快照一旦写入就不会再变化，但 `coverageDays` 依赖「今天」，每天都会变，
 * 因此仍需要 TTL；5 分钟足以挡住历史视图的反复切换，又不会让覆盖天数长期失真。
 */
export const HISTORY_EDGE_TTL_SECONDS = 300;

/** 命中/回源标记头，便于用 curl 确认缓存是否真的生效 */
export const EDGE_CACHE_HEADER = 'x-edge-cache';

/** 取运行时的默认缓存；Node 环境下返回 null */
function defaultEdgeCache(): EdgeCache | null {
  const runtime = (globalThis as { caches?: { default?: EdgeCache } }).caches;
  return runtime?.default ?? null;
}

/** 复制响应并打上缓存命中标记（Cache API 返回的 Response 头可能是只读的，必须重建） */
function cloneWithMarker(response: Response, marker: 'HIT' | 'MISS'): Response {
  const headers = new Headers(response.headers);
  headers.set(EDGE_CACHE_HEADER, marker);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * 包一层边缘缓存。
 *
 * @param request 仅应传入 GET 请求（Cache API 不支持其它方法）
 * @param ttlSeconds 边缘存活时间
 * @param handler 未命中时的回源逻辑
 * @param cache 可注入的缓存实现；默认取 `caches.default`，不存在则跳过缓存
 * @param waitUntil 可注入的 `ctx.waitUntil` 包装器；缺省时等待 `cache.put` 完成，
 *   避免 Workers 在响应返回后提前回收后台任务导致写入丢失（P2-3）
 */
export async function withEdgeCache(
  request: Request,
  ttlSeconds: number,
  handler: () => Promise<Response>,
  cache: EdgeCache | null = defaultEdgeCache(),
  waitUntil?: (task: Promise<unknown>) => void,
): Promise<Response> {
  if (!cache) return handler();

  try {
    const hit = await cache.match(request);
    if (hit) return cloneWithMarker(hit, 'HIT');
  } catch (error) {
    // 缓存读失败不能影响业务：继续回源即可
    console.warn('[edge-cache] 读取缓存失败，直接回源：', error);
  }

  const response = await handler();
  // 只缓存成功响应；其余状态码原样返回，避免缓存污染
  if (response.status !== 200) return response;

  const headers = new Headers(response.headers);
  headers.set(
    'Cache-Control',
    `public, s-maxage=${ttlSeconds}, stale-while-revalidate=${ttlSeconds * 4}`,
  );
  headers.set(EDGE_CACHE_HEADER, 'MISS');

  const body = await response.arrayBuffer();
  const cacheable = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });

  // 写缓存失败只告警：缓存是加速手段，不能把正常的 200 响应变成失败（P2-3）。
  // 有 waitUntil 时交给运行时托管后台任务；否则等待写入完成，避免响应返回后
  // 后台 Promise 尚未落定就被回收而静默丢失缓存。
  const putTask = cache.put(request, cacheable.clone()).catch((error: unknown) => {
    console.warn(`[edge-cache] 写入缓存失败（url=${request.url}）：`, error);
  });
  if (waitUntil) {
    waitUntil(putTask);
  } else {
    await putTask;
  }

  return cacheable;
}
