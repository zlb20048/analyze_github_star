import { NextResponse } from 'next/server';
import { createInternalErrorResponse } from '@/lib/api-errors';
import { enforceRateLimit } from '@/lib/rate-limit';
import { isValidRepoFullName } from '@/lib/repo-name';
import { getRepoDetail, InvalidQueryError } from '@/lib/rankings/service';

/** 使用 Node 运行时：service 走 nodejs_compat（D1 绑定、node:async_hooks 等） */
export const runtime = 'nodejs';
/** 详情依赖实时/本地数据，禁用静态缓存 */
export const dynamic = 'force-dynamic';

/**
 * 仓库详情接口的取舍：
 * 详情优先读本地 repos 表，只有本地缺失时才回查 Search。
 * 这样详情抽屉在离线/限流时仍能打开，也避免每次点击都消耗搜索配额；
 * 因此本接口不会因为上游不可用而 500，最差情况只是 404。
 */

/**
 * GET /api/repos/[...slug]
 * slug 必须恰好为 owner/name 两段；非法路径 400，仓库不存在 404。
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string[] }> },
): Promise<Response> {
  // 详情接口可能按需回查 Search 上游，必须与榜单接口一样先做 IP 限流（P1 遗留观察）：
  // 超限请求不读取数据库、不触上游，也不进入后续参数解析。
  // 使用独立 scope 计数桶，与 /api/rankings 的额度互不影响。
  const limited = enforceRateLimit(request.headers, 'repos');
  if (limited) return limited;

  const { slug } = await context.params;

  if (!Array.isArray(slug) || slug.length !== 2 || slug.some((segment) => !segment)) {
    return NextResponse.json(
      { error: '路径必须为 owner/name 两段，例如 /api/repos/vercel/next.js' },
      { status: 400 },
    );
  }

  const fullName = `${slug[0]}/${slug[1]}`;
  // 使用统一校验（P2-2）：owner 按用户名规则收紧，name 允许 `.` 开头等合法仓库名，
  // 显式拒绝 `.` / `..` 点段与超长输入
  if (!isValidRepoFullName(fullName)) {
    return NextResponse.json({ error: `非法仓库全名 "${fullName}"` }, { status: 400 });
  }

  const windowParam = new URL(request.url).searchParams.get('window')?.trim() || undefined;

  try {
    const detail = await getRepoDetail(fullName, windowParam);
    if (!detail) {
      return NextResponse.json({ error: `未找到仓库 ${fullName}` }, { status: 404 });
    }
    return NextResponse.json({ fullName, ...detail });
  } catch (error) {
    if (error instanceof InvalidQueryError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    return createInternalErrorResponse({
      tag: 'api/repos',
      message: '读取仓库详情失败',
      error,
    });
  }
}
