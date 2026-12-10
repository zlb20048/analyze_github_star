import { NextResponse } from 'next/server';
import { getRanksDates } from '@/lib/db';

/** 使用 Node 运行时：D1 绑定通过 nodejs_compat 获取 */
export const runtime = 'nodejs';
/** 日期列表随每日快照变化，禁止静态化 */
export const dynamic = 'force-dynamic';

/**
 * GET /api/snapshot-dates
 * 返回存在榜单记录的 UTC 日期（降序），供前端历史选择器使用。
 *
 * 以 `ranks` 表为准而不是 `snapshots`：只有写过名次的日期才能查出榜单，
 * 避免前端展示一个点进去为空的日期。
 */
export async function GET(): Promise<NextResponse> {
  try {
    const dates = await getRanksDates();
    return NextResponse.json({ dates });
  } catch (error) {
    console.error('[api/snapshot-dates] 读取快照日期失败：', error);
    const detail = error instanceof Error ? error.message : String(error);
    return NextResponse.json(
      { error: '读取快照日期失败', detail },
      { status: 500 },
    );
  }
}
