/** GitHub API 访问封装：统一超时、认证头、并发控制与错误分类。 */

const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_CONCURRENCY = 4;

/** 上游限流错误，调用方据此决定是否降级到缓存 */
export class RateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RateLimitError';
  }
}

/** 简单的信号量，限制同时进行的上游请求数量 */
let active = 0;
const queue: Array<() => void> = [];

async function acquire(): Promise<void> {
  if (active < MAX_CONCURRENCY) {
    active += 1;
    return;
  }
  await new Promise<void>((resolve) => queue.push(resolve));
  active += 1;
}

function release(): void {
  active -= 1;
  const next = queue.shift();
  if (next) next();
}

/** 构造 GitHub 请求头；有 token 时自动附带认证 */
export function githubHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'github-pulse-dashboard',
  };
  const token = process.env.GITHUB_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/**
 * 发起带超时与并发限制的 GitHub 请求。
 * 403/429 统一抛出 RateLimitError，便于上层做 stale 降级。
 */
export async function ghFetch(url: string, init?: RequestInit): Promise<Response> {
  await acquire();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...init,
      headers: { ...githubHeaders(), ...(init?.headers ?? {}) },
      signal: controller.signal,
      cache: 'no-store',
    });

    if (res.status === 403 || res.status === 429) {
      const remaining = res.headers.get('x-ratelimit-remaining');
      throw new RateLimitError(`GitHub API rate limited (status ${res.status}, remaining ${remaining ?? 'unknown'})`);
    }
    if (!res.ok) {
      throw new Error(`GitHub API error ${res.status} for ${url}`);
    }
    return res;
  } finally {
    clearTimeout(timer);
    release();
  }
}

/** GET JSON 的便捷封装 */
export async function ghJson<T>(url: string): Promise<T> {
  const res = await ghFetch(url);
  return (await res.json()) as T;
}
