import { NextResponse } from 'next/server';
import { z } from 'zod';
import { pruneHttpCache } from '@/lib/db';
import { createInternalErrorResponse } from '@/lib/api-errors';
import {
  SnapshotUnavailableError,
  fetchAndPersistSnapshot,
  isSameOriginRequest,
  isSnapshotAuthorized,
} from '@/lib/rankings/service';

/** 使用 Node 运行时：service 走 nodejs_compat（D1 绑定、node:async_hooks 等） */
export const runtime = 'nodejs';
/** 手动触发写入，禁止任何静态化处理 */
export const dynamic = 'force-dynamic';

/** 请求体：window 可选，默认 weekly；universe 可选，默认不刷新追踪池 */
const bodySchema = z.object({
  window: z.enum(['daily', 'weekly', 'monthly', 'all']).optional(),
  universe: z.boolean().optional(),
});

/**
 * 是否已经提示过「未配置 SNAPSHOT_TOKEN」。
 *
 * 本地开发每次 Cron 都会打一条警告会淹没日志；用一个模块级布尔保证进程生命周期内
 * 只提示一次。生产环境配置令牌后该分支不会触发。
 */
let warnedMissingSnapshotToken = false;

/**
 * POST /api/snapshot
 * 抓取当前榜单并写入 repos/snapshots/ranks。
 * 并发触发会复用同一个进程内任务（防重入），重复执行也只会覆盖当天记录。
 *
 * 参数：
 * - `window`：可放在查询串或请求体里，查询串优先。Cron 与脚本都用查询串，
 *   浏览器的 fetch 用 JSON 体；两种入口必须都能生效（曾经只读请求体，
 *   导致定时任务三个窗口实际都跑了默认窗口，见 CLAUDE.md 的踩坑记录）。
 * - `prune=1`：顺带清理过期缓存行（Daily Cron 使用；普通快照不需要）。
 * - `universe=1`：主流程成功后刷新每日追踪池（Daily Cron 使用；weekly/monthly 不加，
 *   避免同一小时三次抓取头部 Search 结果把配额打满）。
 *   查询串优先、JSON 体 `universe: true` 兜底，与 window 的解析方式保持一致。
 */
export async function POST(request: Request): Promise<NextResponse> {
  // 同源校验：任意页面都能用表单 POST 触发这个接口，必须拦截跨站请求。
  // 不引入 CSRF token，因为没有 Origin 的调用方（curl、cron、服务端脚本）天然放行即可。
  if (!isSameOriginRequest(request.headers)) {
    return NextResponse.json({ error: '跨站请求被拒绝' }, { status: 403 });
  }

  // 鉴权必须紧跟在同源校验之后、任何采集/写库之前：未授权的请求不应触发上游配额消耗，
  // 也不能产生任何副作用。日志只打印 reason，绝不回显令牌。
  const auth = isSnapshotAuthorized(request.headers);
  if (!auth.ok) {
    console.warn(`[api/snapshot] 快照写入鉴权失败：${auth.reason}`);
    // 生产/非本地 Host 未配置令牌属于服务端配置缺失，用 503 提示暂不可用；
    // 已配置令牌但请求令牌缺失/错误才是调用方鉴权失败（401）。
    if (auth.reason === 'missing-config-production') {
      return NextResponse.json(
        { error: '快照写入已禁用：未配置 SNAPSHOT_TOKEN' },
        { status: 503 },
      );
    }
    return NextResponse.json(
      { error: '未授权：缺少或错误的快照令牌' },
      { status: 401 },
    );
  }
  if (auth.reason === 'missing-config' && !warnedMissingSnapshotToken) {
    warnedMissingSnapshotToken = true;
    console.warn(
      '[api/snapshot] 快照写入未配置 SNAPSHOT_TOKEN，当前放行（仅适用于本地开发或显式 ALLOW_INSECURE_SNAPSHOT=1）',
    );
  }

  // 允许空请求体：命令行或健康检查可能不带 body
  let raw: unknown = {};
  try {
    raw = await request.json();
  } catch {
    raw = {};
  }

  const parsed = bodySchema.safeParse(raw ?? {});
  if (!parsed.success) {
    return NextResponse.json(
      { error: '请求体非法', issues: parsed.error.issues.map((issue) => issue.message) },
      { status: 400 },
    );
  }

  // 查询串里的 window 优先：Cron 与 scripts/snapshot.ts 都走这种方式
  const { searchParams } = new URL(request.url);
  const queryWindow = searchParams.get('window');
  const parsedWindow = queryWindow
    ? bodySchema.shape.window.safeParse(queryWindow)
    : null;
  if (queryWindow && !parsedWindow?.success) {
    return NextResponse.json(
      { error: `非法 window "${queryWindow}"` },
      { status: 400 },
    );
  }
  const window = parsedWindow?.success ? parsedWindow.data : parsed.data.window;
  const shouldPrune = searchParams.get('prune') === '1';

  // universe 只认显式开启：查询串 1/true 为真、0/false 为假，非法值直接 400，
  // 避免 `universe=yes` 这类拼写错误被静默当成 false 而让 Cron 漏跑追踪池。
  const queryUniverse = searchParams.get('universe');
  let universe: boolean;
  if (queryUniverse === null) {
    universe = parsed.data.universe ?? false;
  } else if (queryUniverse === '1' || queryUniverse === 'true') {
    universe = true;
  } else if (queryUniverse === '0' || queryUniverse === 'false') {
    universe = false;
  } else {
    return NextResponse.json(
      { error: `非法 universe "${queryUniverse}"，合法值：1 或 0` },
      { status: 400 },
    );
  }

  try {
    const result = await fetchAndPersistSnapshot(window, universe);
    if (shouldPrune) {
      // 清理失败不能影响快照结果：缓存清理只是维护动作，下一次 Cron 会再试
      try {
        await pruneHttpCache();
      } catch (error) {
        console.warn('[api/snapshot] 清理过期缓存失败：', error);
      }
    }
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    if (error instanceof SnapshotUnavailableError) {
      // 两条上游全失败：这不是代码缺陷，用 503 而不是 500，并如实回显 sources，
      // 便于前端/cron 判断是否需要重试而不是把当天标记为「已快照」。
      return NextResponse.json(
        { ok: false, error: error.message, sources: error.sources },
        { status: 503 },
      );
    }
    // 两个上游全失败的 503 属于可公开业务语义；其余未预期异常脱敏处理（P2-1）
    return createInternalErrorResponse({
      tag: 'api/snapshot',
      message: '快照写入失败',
      error,
    });
  }
}
