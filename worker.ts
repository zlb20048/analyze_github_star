/**
 * Cloudflare Worker 自定义入口。
 *
 * 为什么需要它：`@opennextjs/cloudflare` 生成的 `.open-next/worker.js` 只导出
 * `fetch` 处理器（不做 Cron），而本项目需要定时跑快照来累积「增量覆盖率」和
 * rankDelta 所需的历史名次。于是这里把 OpenNext 的处理器原样转发出去，
 * 再补一个 `scheduled` 导出。
 *
 * 注意：这里的请求必须走 `openNextWorker.fetch` 而不是全局 `fetch`——
 * 前者会用 `runWithCloudflareRequestContext` 建立 AsyncLocalStorage 上下文，
 * D1 绑定、`getCloudflareContext()` 都依赖这个上下文；而
 * `global_fetch_strictly_public` 也禁止 Worker fetch 自己的公网域名。
 */

// .open-next/worker.js 只存在于构建产物中，tsc 静态检查时无法解析，故忽略解析错误
// @ts-ignore -- 由 `opennextjs-cloudflare build` 生成
import openNextWorker from './.open-next/worker.js';

/** 定时快照覆盖的窗口：与 UI 的三个有限窗口一致，all 窗口没有增量概念，跳过 */
const CRON_WINDOWS = ['daily', 'weekly', 'monthly'] as const;

/** 内部请求用的占位源站，仅用于拼出 Request；不会真的出网 */
const INTERNAL_ORIGIN = 'https://github-pulse.internal';

/** 与 Cloudflare Workers 的 ExportedHandler 对齐的最小类型，避免引入 workers-types 依赖 */
interface WorkerEnv {
  [binding: string]: unknown;
  /**
   * 快照写入共享密钥。
   * 配置后内部 Cron 请求会带上 `Authorization: Bearer <token>`；
   * 未配置时保持旧行为（服务端只打印一次「未配置」警告），方便本地与预览环境。
   */
  SNAPSHOT_TOKEN?: string;
}

/** Worker 执行上下文（OpenNext 依赖 waitUntil 挂后台任务） */
interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export default {
  /**
   * 页面与 API 请求：完全交给 OpenNext 处理器。
   * 必须透传 env 与 ctx，OpenNext 依赖它们解析绑定和 waitUntil。
   */
  fetch: (request: Request, env: WorkerEnv, ctx: WorkerExecutionContext) =>
    openNextWorker.fetch(request, env, ctx),

  /**
   * Cron 触发：逐个窗口请求内部 `/api/snapshot`。
   *
   * 串行而非并行是有意为之：快照会连续调用 Trending 与 GitHub Search，
   * 串行可以让每个窗口的缓存命中（Trending 10 分钟 TTL）并减少触发限流的概率；
   * 单个窗口失败只记录日志，不中断其余窗口——快照是幂等覆盖语义，
   * 下一次 Cron 会自行补上。
   */
  scheduled: async (
    controller: { scheduledTime: number; cron: string },
    env: WorkerEnv,
    ctx: WorkerExecutionContext,
  ) => {
    const startedAt = new Date(controller.scheduledTime).toISOString();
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
        const response = await openNextWorker.fetch(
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
          console.error(`[cron] 窗口 ${window} 快照失败：HTTP ${response.status} ${body.slice(0, 300)}`);
        } else {
          console.log(`[cron] 窗口 ${window} 快照完成`);
        }
      } catch (error) {
        console.error(`[cron] 窗口 ${window} 快照抛出异常：${(error as Error).message}`);
      }
    }
  },
};
