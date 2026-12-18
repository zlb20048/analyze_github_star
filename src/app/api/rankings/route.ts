import { NextResponse } from 'next/server';
import { z } from 'zod';
import { DEFAULT_EDGE_TTL_SECONDS, HISTORY_EDGE_TTL_SECONDS, withEdgeCache } from '@/lib/edge-cache';
import { enforceRateLimit } from '@/lib/rate-limit';
import { createInternalErrorResponse } from '@/lib/api-errors';
import {
  HistoricalAllWindowUnsupportedError,
  MAX_FILTER_LENGTH,
  SnapshotDateNotFoundError,
  getDashboardData,
  getHistoricalDashboardData,
  InvalidQueryError,
} from '@/lib/rankings/service';
import type { DashboardParams } from '@/lib/rankings/service';
import type { RankingDimension, TimeWindow } from '@/lib/types';
import { DIMENSIONS, HISTORICAL_WINDOWS, TIME_WINDOWS } from '@/lib/utils';

/** 使用 Node 运行时：service 走 nodejs_compat（D1 绑定、node:async_hooks 等） */
export const runtime = 'nodejs';
/** 榜单随上游数据变化，禁用静态缓存 */
export const dynamic = 'force-dynamic';

/** 合法窗口；单独声明为字面量元组，便于 zod 推导枚举类型 */
const windowSchema = z.enum(['daily', 'weekly', 'monthly', 'all']);
/** 合法维度；与 DIMENSIONS 保持同源（此处重复声明是为了拿到字面量类型） */
const dimensionSchema = z.enum(['star-delta', 'new-repos', 'language', 'topic', 'owner']);

/**
 * 文本筛选参数：去除首尾空白，空串视为未提供。
 * 长度上限与 service 层共用 MAX_FILTER_LENGTH，字符集由 service 统一校验并映射 400。
 */
const textSchema = z.string().trim().min(1).max(MAX_FILTER_LENGTH);

/**
 * limit 校验：
 * - 非法数字回退为 20（避免用户输入导致 500）；
 * - 超出范围收敛到 [1, 50]，符合 spec「limit=200 回显 50」的要求。
 */
const limitSchema = z.coerce
  .number()
  .int()
  .catch(20)
  .transform((value) => Math.min(Math.max(value, 1), 50));

/** 把可能为空白的查询参数转换为 undefined */
function optionalText(value: string | null): string | undefined {
  if (value == null) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 400 响应：附带合法取值，方便调用方自诊断。
 * `validWindows` 可覆盖：历史快照不支持 all 时只应列出实际可用的三个窗口，
 * 否则错误体一边说不支持 all 一边把 all 列为合法值会自相矛盾。
 */
function badRequest(message: string, validWindows: TimeWindow[] = TIME_WINDOWS): NextResponse {
  return NextResponse.json(
    { error: message, validWindows, validDimensions: DIMENSIONS },
    { status: 400 },
  );
}

/**
 * GET /api/rankings
 * 查询参数：window / dimension / language / topic / keyword / limit。
 * 非法 window 或 dimension 返回 400；上游失败会降级为空数据集但仍返回 200。
 *
 * 生产环境套一层边缘缓存（默认 30 秒）：同一组参数的榜单在短时间内是稳定的，
 * 边缘命中可以省掉 D1 读取与榜单重算；本地 Node 运行时该层自动失效。
 * 响应头 `x-edge-cache: HIT|MISS` 可用于确认命中情况。
 */
export async function GET(request: Request): Promise<Response> {
  // 限流必须在边缘缓存与业务逻辑之前：被拒绝的请求不应命中/写入边缘缓存，
  // 更不能读取 D1 或触发上游请求（P1-6a）。计数是 per-isolate 尽力而为，见 rate-limit.ts。
  // scope 按路由隔离计数桶，避免与 /api/repos 共享额度互相挤占。
  const limited = enforceRateLimit(request.headers, 'rankings');
  if (limited) return limited;

  // 历史查询的缓存键天然包含 date 查询参数，无需额外拼接；
  // 但 TTL 需要按「是否历史」区分，所以在进入缓存层之前先看一眼 date 是否存在。
  const { searchParams } = new URL(request.url);
  const isHistorical = optionalText(searchParams.get('date')) != null;
  const ttl = isHistorical ? HISTORY_EDGE_TTL_SECONDS : DEFAULT_EDGE_TTL_SECONDS;
  return withEdgeCache(request, ttl, () => computeRankings(request));
}

/** 实际生成榜单的逻辑；与缓存层拆开，便于单测直接调用 */
async function computeRankings(request: Request): Promise<NextResponse> {
  const { searchParams } = new URL(request.url);

  const windowParam = optionalText(searchParams.get('window'));
  const dimensionParam = optionalText(searchParams.get('dimension'));

  // 手工校验 window/dimension：错误信息要能列出合法值，比默认的 zod 报错更可读
  if (windowParam && !windowSchema.safeParse(windowParam).success) {
    return badRequest(`非法 window "${windowParam}"，合法值：${TIME_WINDOWS.join(', ')}`);
  }
  if (dimensionParam && !dimensionSchema.safeParse(dimensionParam).success) {
    return badRequest(`非法 dimension "${dimensionParam}"，合法值：${DIMENSIONS.join(', ')}`);
  }

  const languageParam = optionalText(searchParams.get('language'));
  const topicParam = optionalText(searchParams.get('topic'));
  const keywordParam = optionalText(searchParams.get('keyword'));
  // date 的格式/真实性/未来日期校验统一放在 service，route 只负责转发和映射错误码
  const dateParam = optionalText(searchParams.get('date'));

  // 文本参数做长度校验，防止超长输入进入上游查询
  for (const [name, value] of [
    ['language', languageParam],
    ['topic', topicParam],
    ['keyword', keywordParam],
  ] as const) {
    if (value != null && !textSchema.safeParse(value).success) {
      return badRequest(`非法 ${name}：长度必须在 1 到 ${MAX_FILTER_LENGTH} 个字符之间`);
    }
  }

  const parsedLimit = limitSchema.safeParse(searchParams.get('limit') ?? undefined);

  try {
    // 上面的校验已保证 window/dimension 合法，这里只需做类型收窄
    const params: DashboardParams = {
      window: windowParam as TimeWindow | undefined,
      dimension: dimensionParam as RankingDimension | undefined,
      language: languageParam,
      topic: topicParam,
      keyword: keywordParam,
      limit: parsedLimit.success ? parsedLimit.data : undefined,
    };
    const data = dateParam
      ? await getHistoricalDashboardData({ ...params, date: dateParam })
      : await getDashboardData(params);
    return NextResponse.json(data);
  } catch (error) {
    if (error instanceof HistoricalAllWindowUnsupportedError) {
      // 历史 all 是查询语义错误（400），与「该日期没有快照」（404）明确区分；
      // 服务层已保证在读取快照之前抛出，因此即使日期无快照也会先命中这里。
      return badRequest(error.message, HISTORICAL_WINDOWS);
    }
    if (error instanceof SnapshotDateNotFoundError) {
      // 400 与 404 分开：日期合法但从未采集，前端应提示「该日期无快照」而不是「参数错误」
      return NextResponse.json(
        { error: '该日期没有快照', date: error.date },
        { status: 404 },
      );
    }
    if (error instanceof InvalidQueryError) {
      return badRequest(error.message);
    }
    // 生产环境只回显通用错误与 requestId，原始异常写入服务端日志（P2-1）
    return createInternalErrorResponse({
      tag: 'api/rankings',
      message: '生成榜单失败',
      error,
    });
  }
}
