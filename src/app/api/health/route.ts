import { NextResponse } from 'next/server';
import { getDbStats, getDeltaRanksStats } from '@/lib/db';
import { createInternalErrorResponse } from '@/lib/api-errors';
import { getSecurityWarnings } from '@/lib/rankings/service';

/**
 * 使用 Node 运行时：健康检查要真正触碰 D1 绑定
 * （driver 通过 @opennextjs/cloudflare 的 getCloudflareContext 拿到 DB）。
 */
export const runtime = 'nodejs';
/** 每次都要真实探测，禁止任何缓存 */
export const dynamic = 'force-dynamic';

/**
 * GET /api/health
 *
 * 为什么单独做一个接口：线上出问题时最先要回答的是「数据库通不通、缓存有没有在涨、
 * 快照还在不在跑」。把这些指标放进榜单接口会污染正常响应，放进日志又需要翻后台；
 * 一个纯只读的 JSON 端点既能被 Uptime 探针调用，也能人工 curl。
 *
 * 约定：
 * - 200 `{ ok: true, checkedAt, db, warnings }`：数据库可读；
 *   `warnings` 暴露部署配置告警（如未配置 SNAPSHOT_TOKEN），只含状态文案不含密钥值（P1-5）；
 * - 503 `{ ok: false, error, requestId }`：数据库不可读（绑定缺失、建表失败、D1 故障）；
 *   `requestId` 用于与服务端日志关联，原始异常默认不回显（P2-1）。
 *   探针只需看状态码，不需要解析内容。
 */
export async function GET(): Promise<NextResponse> {
  try {
    // 并行读取：两个统计互不依赖，串行会多一次无谓的 D1 往返
    const [db, deltaRanks] = await Promise.all([getDbStats(), getDeltaRanksStats()]);
    return NextResponse.json({
      ok: true,
      checkedAt: new Date().toISOString(),
      // deltaRanks 反映追踪池预计算是否在正常产出：latestDate 落后说明每日刷新断了，
      // rows=0 说明还没有任何窗口完成过预计算
      db: { ...db, deltaRanks },
      // 配置告警不依赖数据库内容，但只在 200 健康响应里返回，避免探针把告警误当成故障
      warnings: getSecurityWarnings(),
    });
  } catch (error) {
    return createInternalErrorResponse({
      tag: 'api/health',
      message: '数据库不可用',
      error,
      status: 503,
      extra: { ok: false },
    });
  }
}
