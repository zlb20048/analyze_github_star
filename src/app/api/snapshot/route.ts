import { NextResponse } from 'next/server';
import { z } from 'zod';
import { pruneHttpCache } from '@/lib/db';
import { SnapshotUnavailableError, fetchAndPersistSnapshot, isSameOriginRequest } from '@/lib/rankings/service';

/** 使用 Node 运行时：service 走 nodejs_compat（D1 绑定、node:async_hooks 等） */
export const runtime = 'nodejs';
/** 手动触发写入，禁止任何静态化处理 */
export const dynamic = 'force-dynamic';

/** 请求体：window 可选，默认 weekly */
const bodySchema = z.object({
  window: z.enum(['daily', 'weekly', 'monthly', 'all']).optional(),
});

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
 */
export async function POST(request: Request): Promise<NextResponse> {
  // 同源校验：任意页面都能用表单 POST 触发这个接口，必须拦截跨站请求。
  // 不引入 CSRF token，因为没有 Origin 的调用方（curl、cron、服务端脚本）天然放行即可。
  if (!isSameOriginRequest(request.headers)) {
    return NextResponse.json({ error: '跨站请求被拒绝' }, { status: 403 });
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

  try {
    const result = await fetchAndPersistSnapshot(window);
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
    console.error('[api/snapshot] 快照写入失败：', error);
    const detail = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: '快照写入失败', detail }, { status: 500 });
  }
}
