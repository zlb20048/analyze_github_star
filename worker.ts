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
import {
  runScheduledSnapshots,
  type ScheduledWorkerEnv,
} from './src/lib/cron/scheduled';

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
  fetch: (request: Request, env: ScheduledWorkerEnv, ctx: WorkerExecutionContext) =>
    openNextWorker.fetch(request, env, ctx),

  /**
   * Cron 触发：委托 `runScheduledSnapshots` 串行请求各窗口内部 `/api/snapshot`。
   *
   * 周期编排、鉴权头附加与失败降级逻辑都在纯函数模块中，便于单测注入 handler 验证。
   */
  scheduled: async (
    controller: { scheduledTime: number; cron: string },
    env: ScheduledWorkerEnv,
    ctx: WorkerExecutionContext,
  ) => {
    await runScheduledSnapshots({
      fetchSnapshot: (request, workerEnv, workerCtx) =>
        openNextWorker.fetch(request, workerEnv, workerCtx as WorkerExecutionContext),
      env,
      ctx,
      scheduledTime: controller.scheduledTime,
    });
  },
};
