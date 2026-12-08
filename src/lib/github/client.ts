/** GitHub API 访问封装：统一超时、认证头、并发控制与错误分类。 */

/** 单次上游请求的「软超时」：先尝试用 AbortController 优雅取消 */
const DEFAULT_TIMEOUT_MS = 12_000;
/**
 * 软超时之上再加的「硬超时」宽限期。
 *
 * 为什么不能只靠 AbortController：本机出网经由系统代理（`HTTP_PROXY`/`HTTPS_PROXY`
 * 指向本地代理端口），Node 对此类环境变量代理的支持（`EnvHttpProxyAgent`）在
 * Node 22 上仍是 undici 的实验特性——实测存在代理握手阶段不响应 AbortSignal 的情况：
 * `fetch()` 既不 resolve 也不 reject，`await` 会一直挂起。如果只靠「abort 之后等
 * fetch 自己的 Promise 落定」，一旦 abort 不生效，调用方会卡住直到操作系统级别的
 * TCP 超时（可能长达数分钟），复现为「页面一直转圈，好几分钟都没有数据」。
 * 因此必须用一个完全独立于 fetch() Promise 本身的计时器兜底：时间一到就不再等待，
 * 哪怕底层 socket 还没真正断开。
 */
const HARD_TIMEOUT_GRACE_MS = 3_000;
const MAX_CONCURRENCY = 4;
/** 排队等待并发槽位的最长时间：避免某次请求的硬超时清理不够及时时，后续请求无限期排队 */
const QUEUE_WAIT_TIMEOUT_MS = 20_000;

/** 上游限流错误，调用方据此决定是否降级到缓存 */
export class RateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RateLimitError';
  }
}

/** 硬超时错误：fetch() 本身可能仍在后台挂起，但调用方不应再继续等待 */
export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimeoutError';
  }
}

/**
 * 上游返回非 2xx（且不是限流）时的错误。
 *
 * 为什么要把状态码带在错误上：详情类接口需要区分「仓库不存在（404）」与
 * 「上游故障（500/502）」，前者应回 404、后者应保留旧数据并降级；
 * 只靠错误文本匹配状态码既脆弱又容易误判。
 */
export class UpstreamStatusError extends Error {
  /** 上游 HTTP 状态码 */
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'UpstreamStatusError';
    this.status = status;
  }
}

/** 简单的信号量，限制同时进行的上游请求数量 */
let active = 0;
interface QueueEntry {
  resolve: () => void;
  timer: ReturnType<typeof setTimeout>;
}
const queue: QueueEntry[] = [];

async function acquire(): Promise<void> {
  if (active < MAX_CONCURRENCY) {
    active += 1;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const entry: QueueEntry = {
      resolve,
      // 排队也要有尽头：前面的请求如果因为硬超时没能及时释放槽位，
      // 不能让后面的请求跟着无限期等下去。
      timer: setTimeout(() => {
        const idx = queue.indexOf(entry);
        if (idx !== -1) queue.splice(idx, 1);
        reject(new TimeoutError('等待上游请求并发槽位超时'));
      }, QUEUE_WAIT_TIMEOUT_MS),
    };
    queue.push(entry);
  });
  active += 1;
}

function release(): void {
  active -= 1;
  const next = queue.shift();
  if (next) {
    clearTimeout(next.timer);
    next.resolve();
  }
}

/** 构造 GitHub REST/Search API 请求头；有 token 时自动附带认证 */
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
 * 带并发限制 + 双重超时保护的底层请求。
 *
 * 所有访问 GitHub（无论是 REST/Search API 还是 Trending 的 HTML 页面）都必须
 * 经过这里，不能在业务代码里直接 `fetch()`——否则就绕过了超时与并发控制，
 * 一旦那次请求卡住就会直接拖垮整个页面的响应时间。
 */
async function timedFetch(url: string, init?: RequestInit): Promise<Response> {
  await acquire();
  const controller = new AbortController();
  let slotReleased = false;
  // 硬超时触发后可能仍会收到 fetch() 自己最终的 settle（成功或 AbortError），
  // 必须保证槽位只释放一次，否则会把并发计数释放多次，破坏信号量语义。
  const releaseOnce = (): void => {
    if (slotReleased) return;
    slotReleased = true;
    release();
  };

  const softTimer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);

  // 先建好硬超时的计时器引用，这样 fetchTask 落定时才能把它一并清掉，
  // 否则每次正常成功的请求都会留下一个约 15s 后才触发的无用计时器
  // （进程常驻尚可接受，但会拖慢测试进程的干净退出）。
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  const hardTimeout = new Promise<never>((_, reject) => {
    hardTimer = setTimeout(() => {
      // 走到这里说明软超时的 abort() 没能让 fetch() 的 Promise 落定，
      // 不再等待它，直接释放槽位并让调用方降级；fetchTask 之后真落定时
      // releaseOnce 的幂等保护会让它的 finally 变成空操作。
      releaseOnce();
      reject(new TimeoutError(`GitHub 请求硬超时（${url}）`));
    }, DEFAULT_TIMEOUT_MS + HARD_TIMEOUT_GRACE_MS);
  });

  const fetchTask = fetch(url, { ...init, signal: controller.signal, cache: 'no-store' }).finally(
    () => {
      clearTimeout(softTimer);
      clearTimeout(hardTimer);
      releaseOnce();
    },
  );

  return Promise.race([fetchTask, hardTimeout]);
}

/**
 * 发起带超时与并发限制的 GitHub REST/Search API 请求。
 * 403/429 统一抛出 RateLimitError，便于上层做 stale 降级。
 */
export async function ghFetch(url: string, init?: RequestInit): Promise<Response> {
  const res = await timedFetch(url, {
    ...init,
    headers: { ...githubHeaders(), ...(init?.headers ?? {}) },
  });

  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers.get('x-ratelimit-remaining');
    throw new RateLimitError(`GitHub API rate limited (status ${res.status}, remaining ${remaining ?? 'unknown'})`);
  }
  if (!res.ok) {
    throw new UpstreamStatusError(res.status, `GitHub API error ${res.status} for ${url}`);
  }
  return res;
}

/** GET JSON 的便捷封装 */
export async function ghJson<T>(url: string): Promise<T> {
  const res = await ghFetch(url);
  return (await res.json()) as T;
}

/**
 * GET JSON，404 时返回 null 而不是抛错。
 *
 * 只用于「单个资源详情」类接口：那里 404 是业务语义的一部分（资源不存在），
 * 而限流、超时、5xx 仍然照常抛出，交给上层做降级或报错。
 */
export async function ghJsonOrNull<T>(url: string): Promise<T | null> {
  try {
    return await ghJson<T>(url);
  } catch (error) {
    if (error instanceof UpstreamStatusError && error.status === 404) return null;
    throw error;
  }
}

/**
 * 供非 REST API 的 GitHub 请求使用（例如抓取 github.com/trending 的 HTML 页面）：
 * 复用同一套并发限制与双重超时保护，但不强加 `Accept: application/vnd.github+json`
 * 等 REST API 专用请求头，调用方可以完全自定义 headers（例如伪装浏览器 UA）。
 * 状态码判定交给调用方自己处理，因为非 API 响应的错误语义不一定是 403/429=限流。
 */
export async function rawFetch(url: string, init?: RequestInit): Promise<Response> {
  return timedFetch(url, init);
}
