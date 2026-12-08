import { NextResponse } from 'next/server';
import { getRepoDetail, InvalidQueryError } from '@/lib/rankings/service';

/** 使用 Node 运行时：service 走 nodejs_compat（D1 绑定、node:async_hooks 等） */
export const runtime = 'nodejs';
/** 详情依赖实时/本地数据，禁用静态缓存 */
export const dynamic = 'force-dynamic';

/** GitHub 仓库名允许的字符（owner/name 两段） */
const FULL_NAME_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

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
): Promise<NextResponse> {
  const { slug } = await context.params;

  if (!Array.isArray(slug) || slug.length !== 2 || slug.some((segment) => !segment)) {
    return NextResponse.json(
      { error: '路径必须为 owner/name 两段，例如 /api/repos/vercel/next.js' },
      { status: 400 },
    );
  }

  const fullName = `${slug[0]}/${slug[1]}`;
  if (!FULL_NAME_PATTERN.test(fullName)) {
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
    console.error('[api/repos] 读取仓库详情失败：', error);
    const detail = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: '读取仓库详情失败', detail }, { status: 500 });
  }
}
