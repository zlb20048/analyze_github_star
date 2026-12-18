import type { TimeWindow } from '@/lib/types';

/**
 * 历史快照视图的窗口解析纯函数。
 *
 * 为什么单独抽出来：历史快照只落库 daily/weekly/monthly（Cron 不采集 all），
 * 但 URL 深链、浏览器前进后退或旧书签都可能带着 `date=...&window=all`。
 * 把「历史窗口是否受支持」「深链如何回退」「如何识别服务端 400」收敛到纯函数层，
 * 既方便单测覆盖边界，也让 DashboardView 的请求与渲染共用同一个判定，避免两处逻辑漂移。
 */

/** 历史快照回退窗口：weekly 是默认窗口，也是历史视图最常用的查看口径 */
export const HISTORICAL_FALLBACK_WINDOW: TimeWindow = 'weekly';

/** 窗口解析结果 */
export interface ResolvedViewWindow {
  /** 实际发往接口与用于渲染的窗口 */
  window: TimeWindow;
  /** 原始请求是否为「历史 + all」并被纠正；为 true 时页面需要提示用户 */
  correctedFromHistoricalAll: boolean;
}

/**
 * 判断某个时间窗口是否适用于历史快照视图。
 * 历史视图不支持 all（没有历史 all 名次记录），其余三个窗口都有快照落库。
 */
export function isWindowSupportedForHistorical(window: TimeWindow): boolean {
  return window !== 'all';
}

/**
 * 结合视图类型解析实际使用的窗口。
 *
 * 实时视图原样保留请求窗口（all 正常工作）；
 * 历史视图若请求 all，则回退到 weekly 并标记 correctedFromHistoricalAll，
 * 使调用方既能发起合法请求，也能给出明确提示并清理 URL。
 */
export function resolveWindowForView({
  requestedWindow,
  isHistorical,
}: {
  requestedWindow: TimeWindow;
  isHistorical: boolean;
}): ResolvedViewWindow {
  if (isHistorical && !isWindowSupportedForHistorical(requestedWindow)) {
    return {
      window: HISTORICAL_FALLBACK_WINDOW,
      correctedFromHistoricalAll: true,
    };
  }
  return { window: requestedWindow, correctedFromHistoricalAll: false };
}

/**
 * 识别服务端返回的「历史快照不支持 all」400 错误。
 *
 * 前端已经避免发送 date+all，但旧缓存页面或服务端文案变化之外的异常路径仍可能收到 400；
 * 这里按状态码 + 关键文案识别，命中后与深链一样回退提示，而不是把页面停在错误态。
 * 只认 400：5xx 是真正的服务故障，必须保持错误态让用户重试。
 */
export function isHistoricalAllUnsupportedError(
  status: number | undefined,
  message: string | null | undefined,
): boolean {
  if (status !== 400 || typeof message !== 'string') return false;
  return message.includes('历史快照') && message.includes('全部时间');
}
