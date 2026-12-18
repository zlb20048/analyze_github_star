/**
 * 公开接口的轻量速率限制（P1-6a）。
 *
 * 为什么放在进程内：当前部署只有 D1 + Assets 绑定，没有 Cloudflare Rate Limiting
 * 绑定或 KV/Durable Object；新增绑定会破坏「控制台连接 GitHub 自动部署」的零配置路径。
 * 因此先提供 per-isolate 的固定窗口计数器，在单实例内挡住突发刷取。
 *
 * 已知取舍：Workers 多实例下每个 isolate 各自计数，总量上限约为
 * `120 × 活跃实例数`，只能尽力而为，不是全局精确限流。未来若接入 Cloudflare
 * Rate Limiting 绑定，可只替换 `checkRateLimit` 实现而不改路由语义。
 */

/** 固定计数窗口长度：60 秒 */
export const RATE_LIMIT_WINDOW_MS = 60_000;
/** 单个 IP 每个窗口允许的最大请求数 */
export const RATE_LIMIT_MAX_REQUESTS = 120;
/**
 * 进程内最多跟踪的客户端 IP 数。
 *
 * 计数表本身也是无界输入（IP 头可伪造），必须有容量上限：
 * 达到上限时先清理过期窗口，再按插入顺序淘汰最旧条目，防止内存被撑大。
 */
export const RATE_LIMIT_MAX_CLIENTS = 5_000;

interface RateBucket {
  /** 当前窗口内已计数次数（含被拒绝的请求） */
  count: number;
  /** 当前窗口结束时间戳（毫秒） */
  resetAt: number;
}

/** 每个客户端 key 的当前窗口计数；Map 的插入顺序用于容量淘汰 */
const buckets = new Map<string, RateBucket>();

/** 限流检查结果，供路由构造响应头或单测断言 */
export interface RateLimitResult {
  /** 本次请求是否放行 */
  allowed: boolean;
  /** 每窗口上限 */
  limit: number;
  /** 当前窗口剩余可用次数 */
  remaining: number;
  /** 被拒绝时建议等待的秒数（正整数）；放行时为 0 */
  retryAfterSeconds: number;
}

/**
 * 提取客户端 IP。
 *
 * 优先使用 Cloudflare 边缘写入的 `cf-connecting-ip`（客户端无法伪造）；
 * 本地或其他代理场景回退到 `x-forwarded-for` 第一段；都没有时归并为 `unknown`，
 * 使无头请求共享一个桶而不是绕过限流。
 */
export function getClientIp(headers: Headers): string {
  const cfIp = headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;
  const forwarded = headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return 'unknown';
}

/** 先清理所有已过期窗口，避免它们继续占用容量 */
function pruneExpiredBuckets(now: number): void {
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}

/**
 * 固定窗口计数检查。
 *
 * @param identifier 客户端标识（通常为 IP）
 * @param now 当前时间戳（毫秒），可注入以便单测验证窗口重置
 */
export function checkRateLimit(
  identifier: string,
  now: number = Date.now(),
): RateLimitResult {
  let bucket = buckets.get(identifier);
  if (bucket && bucket.resetAt <= now) {
    buckets.delete(identifier);
    bucket = undefined;
  }
  if (!bucket) {
    if (buckets.size >= RATE_LIMIT_MAX_CLIENTS) {
      pruneExpiredBuckets(now);
      // 清理过期项后仍满，则淘汰最早插入的条目（Map 迭代顺序即插入顺序）
      while (buckets.size >= RATE_LIMIT_MAX_CLIENTS) {
        const oldest = buckets.keys().next().value;
        if (oldest === undefined) break;
        buckets.delete(oldest);
      }
    }
    bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    buckets.set(identifier, bucket);
  }

  bucket.count += 1;
  const allowed = bucket.count <= RATE_LIMIT_MAX_REQUESTS;
  return {
    allowed,
    limit: RATE_LIMIT_MAX_REQUESTS,
    remaining: Math.max(0, RATE_LIMIT_MAX_REQUESTS - bucket.count),
    retryAfterSeconds: allowed
      ? 0
      : Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
  };
}

/**
 * 路由入口使用的限流守卫：通过返回 null，超限返回带 `Retry-After` 的 429 响应。
 *
 * 抽成返回 Response 的函数而不是在 route 内联，是为了让 vitest 直接验证
 * 429 状态码与响应头（route.ts 依赖 `@/` 别名，当前单测配置不直接导入路由文件）。
 *
 * `scope` 为路由命名空间前缀：每个路由使用独立的计数桶，避免高频打开仓库详情
 * 把榜单接口的额度一起打满（P2 评审观察）。同一 IP 在不同 scope 下互不影响，
 * 但仍共享同一张有界计数表（容量按 `scope:ip` 条目数计算）。
 *
 * @param headers 请求头，用于提取客户端 IP
 * @param scope 路由命名空间，例如 `rankings` / `repos`；缺省归入 `default`
 * @param now 当前时间戳（毫秒），可注入以便单测确定性验证
 */
export function enforceRateLimit(
  headers: Headers,
  scope: string = 'default',
  now: number = Date.now(),
): Response | null {
  const normalizedScope = scope.trim() || 'default';
  const result = checkRateLimit(`${normalizedScope}:${getClientIp(headers)}`, now);
  if (result.allowed) return null;
  return new Response(JSON.stringify({ error: '请求过于频繁，请稍后重试' }), {
    status: 429,
    headers: {
      'Content-Type': 'application/json',
      'Retry-After': String(result.retryAfterSeconds),
    },
  });
}

/** 当前跟踪的客户端数量（测试与诊断用） */
export function getRateLimitTrackedClients(): number {
  return buckets.size;
}

/** 清空计数表（测试用） */
export function resetRateLimitState(): void {
  buckets.clear();
}
