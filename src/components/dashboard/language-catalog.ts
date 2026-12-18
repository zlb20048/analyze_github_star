import type { RankingDimension, TimeWindow } from '@/lib/types';

/**
 * 语言候选目录的请求上下文与缓存 key（P2-12 / 评审观察收口）。
 *
 * 为什么把上下文 key 与查询串抽成纯函数：
 * - 旧实现只按 `TimeWindow` 缓存，切换到历史日期或 topic/keyword 筛选后
 *   会复用另一上下文的目录，导致下拉选项与实际榜单不一致；
 * - 补拉请求原先未携带 `dimension`，在 `new-repos` 等维度下拿到的是默认
 *   `star-delta` 维度的语言目录；现在 key 与请求都带 `dimension`，与主请求口径一致；
 * - 抽出来后可以单测验证 key 至少包含 `window` 与 `date`，请求查询串带齐
 *   日期、维度与筛选上下文，同时永远不携带 `language` 本身（目录不能被已选语言收窄）。
 */
export interface LanguageCatalogContext {
  window: TimeWindow;
  /** 当前榜单维度；缺省按 `star-delta` 处理 */
  dimension?: RankingDimension;
  /** 历史快照日期；实时视图为 null/缺省 */
  date?: string | null;
  /** 当前 topic 筛选；缺省或空串表示未筛选 */
  topic?: string;
  /** 当前 keyword 筛选；缺省或空串表示未筛选 */
  keyword?: string;
}

/** 归一化维度：缺省与空串都回落到默认维度 `star-delta` */
function normaliseDimension(dimension: RankingDimension | undefined): RankingDimension {
  return dimension && dimension.trim() ? dimension : 'star-delta';
}

/**
 * 生成语言目录缓存 key。
 *
 * 使用 JSON 元组编码避免分隔符冲突：key 至少含 `window` 与 `date`，
 * 并包含 `dimension` 与 topic/keyword 筛选上下文；`language` 刻意不参与
 *（目录要覆盖所有语言）。
 */
export function buildLanguageCatalogKey(context: LanguageCatalogContext): string {
  return JSON.stringify([
    context.window,
    normaliseDimension(context.dimension),
    context.date?.trim() ?? '',
    context.topic?.trim() ?? '',
    context.keyword?.trim() ?? '',
  ]);
}

/**
 * 生成补拉语言目录的查询串。
 *
 * 带 `window`、当前 `dimension`（未指定时不附加，交由服务端默认）、历史 `date`
 * 与当前 topic/keyword 筛选，刻意不带 `language`：请求结果用于生成语言下拉选项，
 * 必须是不受已选语言收窄的目录，并与主请求的维度口径一致。
 */
export function buildLanguageCatalogSearch(context: LanguageCatalogContext): string {
  const params = new URLSearchParams({ window: context.window });
  if (context.dimension && context.dimension.trim()) {
    params.set('dimension', context.dimension);
  }
  const date = context.date?.trim();
  if (date) params.set('date', date);
  const topic = context.topic?.trim();
  if (topic) params.set('topic', topic);
  const keyword = context.keyword?.trim();
  if (keyword) params.set('keyword', keyword);
  return params.toString();
}
