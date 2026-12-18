import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createInternalErrorResponse } from '@/lib/api-errors';
import { isValidRepoFullName } from '@/lib/repo-name';
import { getRepoHistory } from '@/lib/rankings/service';

/** 使用 Node 运行时：service 走 nodejs_compat（D1 绑定、node:async_hooks 等） */
export const runtime = 'nodejs';
/** 历史序列随快照写入变化，禁用静态缓存 */
export const dynamic = 'force-dynamic';

/** 查询参数校验：fullName 必须是 owner/name，days 限制在 1~365 */
const querySchema = z.object({
  // 复用统一的仓库全名校验（P2-2）：owner 按用户名规则收紧，name 允许 `.` 开头等
  // 合法仓库名，显式拒绝 `.` / `..` 点段与超长输入
  fullName: z
    .string()
    .trim()
    .refine(isValidRepoFullName, 'fullName 必须为合法的 owner/name 形式'),
  // 默认 30 天与前端趋势图的默认区间一致；上限 365 防止一次读出全部历史
  days: z.coerce.number().int().min(1).max(365).default(30),
});

/**
 * 本接口只读本地数据库，不触发任何上游请求。
 * 历史曲线是采集的副产品，缺失时应当优雅降级为空序列，
 * 由前端展示「历史不足」占位，而不是让接口报错。
 */

/**
 * GET /api/history?fullName=owner/name&days=30
 * 返回仓库的快照序列（日期升序）；没有快照时 points 为空数组，而不是 404。
 */
export async function GET(request: Request): Promise<NextResponse> {
  const { searchParams } = new URL(request.url);
  const parsed = querySchema.safeParse({
    fullName: searchParams.get('fullName') ?? undefined,
    days: searchParams.get('days') ?? undefined,
  });

  if (!parsed.success) {
    return NextResponse.json(
      {
        error: '查询参数非法',
        issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
      },
      { status: 400 },
    );
  }

  const { fullName, days } = parsed.data;

  try {
    const points = await getRepoHistory(fullName, days);
    return NextResponse.json({ fullName, days, points });
  } catch (error) {
    return createInternalErrorResponse({
      tag: 'api/history',
      message: '读取快照历史失败',
      error,
    });
  }
}
