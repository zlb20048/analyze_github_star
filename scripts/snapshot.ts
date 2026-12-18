/**
 * 快照命令行脚本：`npm run snapshot`。
 *
 * 为什么改成 HTTP 调用：数据层已迁移到 Cloudflare D1，D1 绑定只能通过
 * Cloudflare 运行时上下文获取（`getCloudflareContext()`）。本地直接 import
 * `fetchAndPersistSnapshot` 会因为没有绑定而报错，所以脚本改为请求已经运行在
 * 该运行时里的 `/api/snapshot`（`npm run dev` 或 Cloudflare 上的部署），
 * 口径由后端 service 保证唯一。
 *
 * 注意：Cloudflare 上的生产环境不需要这个脚本——`wrangler.jsonc` 里的 Cron
 * 触发器会每天调用一次 `scheduled`，由 worker.ts 内部走同一接口。
 *
 * 用法：
 *   npm run snapshot                                  # 依次抓取 daily/weekly/monthly
 *   npm run snapshot -- --window=weekly               # 只抓取指定窗口
 *   npm run snapshot -- --window=daily,weekly
 *   npm run snapshot -- --url=https://pulse.example.com
 *   npm run snapshot -- --window=daily --universe      # 顺带刷新每日追踪池
 *   PULSE_URL=http://localhost:4000 npm run snapshot  # 也可以走环境变量
 */

import { pathToFileURL } from 'node:url';
import type { TimeWindow } from '../src/lib/types';
import { isTimeWindow } from '../src/lib/utils';

/** 默认抓取三个带 Trending 榜单的窗口；all 窗口没有 Trending 数据，按需手动指定 */
const DEFAULT_WINDOWS: TimeWindow[] = ['daily', 'weekly', 'monthly'];

/** 默认目标地址：本地 `npm run dev` 的默认端口 */
const DEFAULT_BASE_URL = 'http://localhost:3000';

/** 单个窗口的请求超时：抓取两路上游 + 写库，给足 90 秒 */
export const REQUEST_TIMEOUT_MS = 90_000;

/** 取 `--flag=value` 形式的参数值 */
function readFlag(argv: string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  const hit = argv.find((item) => item.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : undefined;
}

/** 判断是否存在某个无值开关（例如 `--universe`）；支持 `--flag` 与 `--flag=...` 两种写法 */
export function hasFlag(argv: string[], flag: string): boolean {
  return argv.some((item) => item === flag || item.startsWith(`${flag}=`));
}

/** 解析 `--window=` 参数，非法值直接报错，避免「静默抓了空数据」 */
export function parseWindows(argv: string[]): TimeWindow[] {
  const raw = readFlag(argv, '--window');
  if (!raw) return DEFAULT_WINDOWS;

  const windows = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  const invalid = windows.filter((item) => !isTimeWindow(item));
  if (invalid.length > 0) {
    throw new Error(`非法窗口：${invalid.join(', ')}；合法值：daily, weekly, monthly, all`);
  }
  return windows as TimeWindow[];
}

/** 解析目标站点地址，去掉尾部斜杠避免拼出 `//api/snapshot` */
export function parseBaseUrl(argv: string[]): string {
  const raw = readFlag(argv, '--url') ?? process.env.PULSE_URL ?? DEFAULT_BASE_URL;
  return raw.replace(/\/+$/, '');
}

/** `/api/snapshot` 成功响应的最小形状（其余字段仅用于日志） */
export interface SnapshotResponse {
  ok?: boolean;
  window?: TimeWindow;
  date?: string;
  repos?: number;
  snapshots?: number;
  sources?: { trending?: boolean; search?: boolean };
  /** 追踪池刷新摘要；未请求 universe 时缺省 */
  universe?: { ok?: boolean; fetched?: number; deltaRanks?: number; error?: string };
  error?: string;
  detail?: string;
}

/** shootSnapshot 的可注入依赖（测试用，避免真实网络与长超时） */
export interface ShootSnapshotOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
}

/**
 * 请求一个窗口的快照。
 *
 * 失败时抛出带上下文的错误：路由可能返回 401（令牌缺失/错误）、403（跨站保护）、
 * 400（参数非法）、500（内部异常）或 503（两条上游全挂，响应体里带 sources），
 * 这些都原样透出来，方便排查是配额、网络还是代码问题。
 *
 * @param universe 是否透传 `universe=1`；追踪池失败只在响应里体现为 universe.ok=false，
 *   不会让整个快照请求失败（服务端已降级），因此这里无需特殊处理。
 * @param options 可注入 fetch/超时/环境变量，便于单测确定性覆盖超时与鉴权头
 */
export async function shootSnapshot(
  baseUrl: string,
  window: TimeWindow,
  universe: boolean,
  options: ShootSnapshotOptions = {},
): Promise<SnapshotResponse> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  // 与 worker.ts 保持一致：配置了 SNAPSHOT_TOKEN 才附加鉴权头，
  // 未配置时脚本行为与旧版本完全相同（服务端有开发环境放行路径）。
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (env.SNAPSHOT_TOKEN) {
    headers.authorization = `Bearer ${env.SNAPSHOT_TOKEN}`;
  }
  const query = `window=${window}${universe ? '&universe=1' : ''}`;
  let response: Response;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // 同时传 AbortSignal 与独立计时竞速：前者通知底层取消请求，后者保证即使
    // 注入/运行时的 fetch 实现不响应 signal（或代理层忽略 abort）也不会永久挂住脚本。
    const requestPromise = fetchImpl(`${baseUrl}/api/snapshot?${query}`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const timeoutError = new Error(`窗口 ${window} 请求超时（超过 ${timeoutMs}ms）`);
        timeoutError.name = 'TimeoutError';
        reject(timeoutError);
      }, timeoutMs);
    });
    response = await Promise.race([requestPromise, timeoutPromise]);
  } catch (error) {
    // 超时（TimeoutError/AbortError）补上窗口与超时值，便于脚本日志直接定位
    const name = error instanceof Error ? error.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new Error(`窗口 ${window} 请求超时（超过 ${timeoutMs}ms）`);
    }
    throw error;
  } finally {
    // 成功或失败后都清理计时器，避免脚本/测试残留定时句柄
    if (timer !== undefined) clearTimeout(timer);
  }

  const text = await response.text();
  let body: SnapshotResponse = {};
  try {
    body = text ? (JSON.parse(text) as SnapshotResponse) : {};
  } catch {
    // 非 JSON 响应（例如反向代理的 HTML 错误页）保留原文，便于定位
    throw new Error(`窗口 ${window} 返回非 JSON 响应（HTTP ${response.status}）：${text.slice(0, 300)}`);
  }

  if (!response.ok || body.ok !== true) {
    const detail = body.detail ? `：${body.detail}` : '';
    const sources = body.sources
      ? `（trending=${String(body.sources.trending)}, search=${String(body.sources.search)}）`
      : '';
    throw new Error(`HTTP ${response.status} ${body.error ?? '快照失败'}${detail}${sources}`);
  }

  return body;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const windows = parseWindows(argv);
  const baseUrl = parseBaseUrl(argv);
  const universe = hasFlag(argv, '--universe');
  console.log(`[snapshot] 目标地址 ${baseUrl}`);
  if (universe) console.log('[snapshot] 已开启追踪池刷新（universe=1）');

  for (const window of windows) {
    try {
      const result = await shootSnapshot(baseUrl, window, universe);
      const universeLog = result.universe
        ? ` universeOk=${result.universe.ok} universeFetched=${result.universe.fetched} deltaRanks=${result.universe.deltaRanks}`
        : '';
      console.log(
        `[snapshot] window=${result.window} date=${result.date} repos=${result.repos} ` +
          `snapshots=${result.snapshots} trending=${result.sources?.trending} search=${result.sources?.search}${universeLog}`,
      );
      if (result.universe && result.universe.ok === false) {
        // 追踪池失败不影响快照成功，但仍要提示，避免长期无声降级
        console.warn(`[snapshot] window=${window} 追踪池刷新失败：${result.universe.error ?? '未知原因'}`);
      }
    } catch (error) {
      // 单个 window 失败不中断其余 window（它们相互独立），
      // 但要让整体退出码反映失败，避免 cron 把「全失败却退出码 0」误判为成功。
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[snapshot] window=${window} 快照失败：${reason}`);
      process.exitCode = 1;
    }
  }
}

/**
 * 仅当脚本作为 CLI 主模块直接运行时才执行 main。
 *
 * 抽成显式判断是为了让单测可以 import 参数解析与 shootSnapshot 而不触发真实请求/退出进程；
 * `import.meta.url` 与入口文件路径比较在 tsx 与 Node ESM 下均可靠。
 */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  // 成功与失败都显式设置退出码，便于 cron/CI 判断结果；
  // 用 process.exitCode 而不是直接 exit(0)，保留上面 catch 中设置的失败码。
  main()
    .then(() => process.exit(process.exitCode ?? 0))
    .catch((error) => {
      console.error('[snapshot] 执行失败：', error);
      process.exit(1);
    });
}
