import type { RankingDimension, TimeWindow } from '../../lib/types';

/** 判断「名次变化」列是否展示所需的输入 */
export interface RankDeltaVisibilityInput {
  /** 当前是否处于历史快照视图 */
  isHistorical: boolean;
  /** 是否存在生效中的语言 / 主题 / 关键词筛选 */
  hasActiveFilters: boolean;
  /** 当前榜单维度 */
  dimension: RankingDimension;
  /** 当前时间窗口 */
  timeWindow: TimeWindow;
  /** 服务端显式声明；旧服务端缺省时按维度与窗口回退判断 */
  rankDeltaAvailable?: boolean;
  /**
   * 当前渲染响应所属的窗口；与请求窗口不一致说明是切换前的旧数据（仍在刷新中）。
   * 用于在切换窗口/维度后的首个响应返回前隐藏名次变化列，避免旧数据短暂误导展示。
   */
  responseWindow?: TimeWindow;
  /** 当前渲染响应所属的维度；与请求维度不一致同样视为切换前的旧数据 */
  responseDimension?: RankingDimension;
}

/**
 * 判断是否展示榜单的「名次变化」列（P1-8 / P2-17）。
 *
 * 为什么单独抽成纯函数：表格把 `rankDelta === null` 渲染为「新上榜」，而后端在
 * 筛选、历史视图、all 窗口或非增量维度下都会返回 null（语义是「不适用」）。
 * 必须同时考虑服务端显式标记与当前筛选状态，才能保证不把不适用误读成新上榜；
 * 抽出来也让这段前端条件可以直接单测，而不依赖渲染整棵组件树。
 */
export function shouldShowRankDelta({
  isHistorical,
  hasActiveFilters,
  dimension,
  timeWindow,
  rankDeltaAvailable,
  responseWindow,
  responseDimension,
}: RankDeltaVisibilityInput): boolean {
  // 历史视图与筛选态立即隐藏：即使响应还是切换前的旧数据，也不应展示误导性列
  if (isHistorical || hasActiveFilters) return false;
  // 只有增量榜且非累计窗口才存在名次变化；该前置条件在读取服务端标记前始终生效，
  // 避免切换到 language/new-repos/all 后旧响应的 rankDeltaAvailable=true 短暂露出该列
  if (dimension !== 'star-delta' || timeWindow === 'all') return false;
  // 响应仍属于切换前的窗口/维度时隐藏，等新数据到达后再展示
  if (responseWindow !== undefined && responseWindow !== timeWindow) return false;
  if (responseDimension !== undefined && responseDimension !== dimension) return false;
  // 服务端显式返回值优先，避免前后端各自推导口径漂移
  if (typeof rankDeltaAvailable === 'boolean') return rankDeltaAvailable;
  // 兼容旧服务端（未返回 rankDeltaAvailable）：前置条件已满足时按旧口径展示
  return true;
}
