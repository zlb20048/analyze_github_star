/**
 * Worker Cron 定时任务的纯编排逻辑（P2-14）。
 *
 * 为什么从 `worker.ts` 抽出来：`worker.ts` 顶层 import 了构建产物
 * `./.open-next/worker.js`，单测无法直接加载。把「按窗口串行请求内部快照接口」
 * 的编排抽成只依赖注入 `fetchSnapshot` 的函数后，可以完整验证：
 * - daily 附带 `universe=1`、最后一个窗口附带 `prune=1`；
 * - 配置 `SNAPSHOT_TOKEN` 时附加 Bearer 头，未配置时不附加；
 * - 单窗口失败只记录日志，不中断后续窗口。
 */

/** 定时快照覆盖的窗口：与 UI 的三个有限窗口一致，all 窗口没有增量概念，跳过 */
export const CRON_WINDOWS = ['daily', 'weekly', 'monthly'] as const;

/** 内部请求用的占位源站，仅用于拼出 Request；不会真的出网 */
export const INTERNAL_ORIGIN = 'https://github-pulse.internal';

/** Worker 环境的最小类型（与 Cloudflare Workers 结构兼容） */
export interface ScheduledWorkerEnv {
  [binding: string]: unknown;
  /**
   * 快照写入共享密钥。
   * 配置后内部 Cron 请求会带上 `Authorization: Bearer <token>`；
   * 未配置时保持旧行为（服务端在非生产/本地放行，生产 fail-closed）。
   */
  SNAPSHOT_TOKEN?: string;
}

/** 注入的请求处理器；生产由 `openNextWorker.fetch` 提供 */
export type SnapshotFetchHandler = (
  request: Request,
  env: ScheduledWorkerEnv,
  ctx: unknown,
) => Promise<Response>;

/** runScheduledSnapshots 参数 */
export interface ScheduledRunOptions {
  fetchSnapshot: SnapshotFetchHandler;
  env: ScheduledWorkerEnv;
  ctx: unknown;
  scheduledTime: number;
  /** 可注入日志函数，便于测试断言 */
  log?: (message: string) => void;
  /** 可注入错误日志函数，便于测试断言 */
  error?: (message: string) => void;
}

/**
 * 逐窗口串行触发内部 `/api/snapshot`。
 *
 * 串行而非并行是有意为之：快照会连续调用 Trending 与 GitHub Search，
 * 串行可以让每个窗口的缓存命中（Trending 10 分钟 TTL）并减少触发限流的概率；
 * 单个窗口失败只记录日志，不中断其余窗口——快照是幂等覆盖语义，
 * 下一次 Cron 会自行补上。
 */
export async function runScheduledSnapshots({
  fetchSnapshot,
  env,
  ctx,
  scheduledTime,
  log = console.log,
  error = console.error,
}: ScheduledRunOptions): Promise<void> {
  const startedAt = new Date(scheduledTime).toISOString();
  for (const [index, window] of CRON_WINDOWS.entries()) {
    // 最后一个窗口顺带做一次过期缓存清理：一天一次足够，且复用同一次 Cron 触发
    const isLast = index === CRON_WINDOWS.length - 1;
    // 追踪池只需每天刷新一次；跟随 daily 窗口触发，weekly/monthly 不再重复抓取
    const withUniverse = window === 'daily';
    try {
      // 只在配置了共享密钥时才附加鉴权头：本地/预览环境没有该 secret，
      // 服务端也有「未配置即放行」的开发路径。
      const headers: Record<string, string> = { 'x-scheduled-at': startedAt };
      if (env.SNAPSHOT_TOKEN) {
        headers.authorization = `Bearer ${env.SNAPSHOT_TOKEN}`;
      }
      const response = await fetchSnapshot(
        new Request(
          `${INTERNAL_ORIGIN}/api/snapshot?window=${window}${withUniverse ? '&universe=1' : ''}${isLast ? '&prune=1' : ''}`,
          {
            method: 'POST',
            headers,
          },
        ),
        env,
        ctx,
      );
      if (!response.ok) {
        const body = await response.text();
        error(`[cron] 窗口 ${window} 快照失败：HTTP ${response.status} ${body.slice(0, 300)}`);
      } else {
        log(`[cron] 窗口 ${window} 快照完成`);
      }
    } catch (caught) {
      error(`[cron] 窗口 ${window} 快照抛出异常：${(caught as Error).message}`);
    }
  }
}
