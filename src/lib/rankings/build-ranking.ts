import type {
  DashboardData,
  DeltaSource,
  LanguageStat,
  OwnerStat,
  RankedRepo,
  RankingDimension,
  RepoRecord,
  TimeWindow,
  TopicStat,
} from '../types';
import { WINDOWS, daysAgo } from '../utils';
import { aggregateLanguages, aggregateOwners, aggregateTopics, sortRanked } from './compute';

/**
 * 榜单构建层（纯函数）。
 *
 * 为什么单独成层：排名口径（按维度选排序字段、窗口内新建过滤、名次变化、聚合基数、
 * 增量来源归纳、汇总 totals）全都是有业务含义的规则，却被夹在 getDashboardData 的
 * 抓取 / 缓存 / 数据库往返之间，只能通过 mock 整条 IO 链才能测到。
 * 抽成纯函数后，规则本身可以用普通数组输入直接断言，IO 只剩「拿到数据、把结果装回去」。
 *
 * 这一层不读数据库、不发请求：需要历史名次时由调用方传入 previousRanks，
 * 是否值得查询由 needsRankDelta 判断，条件与规则放在同一处，避免两边漂移。
 */

/** 汇总口径，与 DashboardData.totals 同源，避免两份类型各自演化 */
export type RankingTotals = DashboardData['totals'];

/** 榜单构建入参 */
export interface BuildRankingInput {
  window: TimeWindow;
  dimension: RankingDimension;
  /** 返回条数上限（调用方已完成参数收敛） */
  limit: number;
  /** 已计算增量、已应用筛选的仓库池 */
  filtered: RankedRepo[];
  /** 是否带有筛选条件；有筛选时名次变化没有意义 */
  hasAnyFilter: boolean;
  /** 上一次同日整张榜的名次（fullName → 名次，1 起）；不计算时为 null */
  previousRanks: ReadonlyMap<string, number> | null;
}

/** 榜单构建结果 */
export interface RankingResult {
  /** 当前页（已按 limit 截断） */
  items: RankedRepo[];
  /** 全量结果数（未截断），前端用它显示「共 N 个，展示前 M 个」 */
  total: number;
  newRepos: RankedRepo[];
  languages: LanguageStat[];
  topics: TopicStat[];
  owners: OwnerStat[];
  totals: RankingTotals;
  deltaSources: Record<DeltaSource, number>;
  deltaSource: DeltaSource;
}

/**
 * 名次变化只在「增量榜 + 非累计窗口 + 无任何筛选」时有意义。
 *
 * 当前名次用的是筛选后 items 的下标，而历史名次来自未筛选的全局 ranks 表；
 * 一旦存在筛选，两者口径不可比，相减只会得到无意义的大数字。
 * 该判断同时决定调用方是否值得多打一次 getRanksAt 查询，因此导出复用。
 */
export function needsRankDelta(
  dimension: RankingDimension,
  window: TimeWindow,
  hasAnyFilter: boolean,
): boolean {
  return dimension === 'star-delta' && window !== 'all' && !hasAnyFilter;
}

/** star 降序（并列时按全名升序，保证结果稳定） */
function sortByStarsDesc(items: RankedRepo[]): RankedRepo[] {
  return [...items].sort((a, b) => b.stars - a.stars || a.fullName.localeCompare(b.fullName));
}

/** 判断仓库是否在窗口内创建；createdAt 缺失时一律视为「非新建」 */
function isCreatedWithin(repo: RepoRecord, sinceDate: string): boolean {
  if (!repo.createdAt) return false;
  return repo.createdAt.slice(0, 10) >= sinceDate;
}

/**
 * 把「已筛选的仓库池」组装成一份完整榜单。
 *
 * 顺序固定为：选排序口径 → 计算窗口内新建 → 写名次变化 → 聚合 → 归纳来源与汇总。
 * 先排序后聚合，保证 items、totals 与图表聚合都来自同一份数据，不会出现
 * 「表格 20 行、图上说没有数据」这种自相矛盾的页面。
 */
export function buildRanking({
  window,
  dimension,
  limit,
  filtered,
  hasAnyFilter,
  previousRanks,
}: BuildRankingInput): RankingResult {
  // 窗口内新建：all 窗口没有「新建」语义，固定返回空数组（接口契约）
  const newRepos =
    window === 'all'
      ? []
      : sortByStarsDesc(
          filtered.filter((repo) => isCreatedWithin(repo, daysAgo(WINDOWS[window].days))),
        );

  // 新星仓库维度直接用上面这批仓库：它的排名字段就是当前 star，而不是窗口增量
  const ordered = dimension === 'new-repos' ? newRepos : sortRanked(filtered, window);

  // 名次变化就地写进副本：调用方持有的 filtered 可能是别处仍在使用的对象，
  // 纯函数不应该修改入参（这里多一次浅拷贝换取可预测的调用语义）
  const withRanks =
    previousRanks && needsRankDelta(dimension, window, hasAnyFilter)
      ? ordered.map((repo, index) => {
          const previousRank = previousRanks.get(repo.fullName) ?? null;
          // 正数表示名次上升（例如上次第 14、本次第 10 → +4）
          return { ...repo, rankDelta: previousRank == null ? null : previousRank - (index + 1) };
        })
      : ordered;

  const page = withRanks.slice(0, Math.max(0, limit));

  // 聚合基数必须与被展示的榜单同源：新星仓库维度只展示窗口内新建的仓库，
  // 若按整个候选池聚合，环形图会统计表格里根本不存在的仓库。
  const aggregateBase = dimension === 'new-repos' ? newRepos : filtered;
  const languages = aggregateLanguages(aggregateBase);
  const topics = aggregateTopics(aggregateBase);
  const owners = aggregateOwners(aggregateBase);

  // 增量来源计数基于当前页，前端据此提示「快照历史是否足够」
  const deltaSources: Record<DeltaSource, number> = {
    snapshot: 0,
    trending: 0,
    insufficient: 0,
  };
  for (const item of page) deltaSources[item.deltaSource] += 1;

  // 取出现次数最多的来源作为整体口径：界面只展示一句提示，必须给出单一答案；
  // 并列时保留先遍历到的（snapshot > trending > insufficient），因为快照口径最可信。
  let dominantSource: DeltaSource = 'insufficient';
  let dominantCount = 0;
  for (const [source, count] of Object.entries(deltaSources) as Array<[DeltaSource, number]>) {
    if (count > dominantCount) {
      dominantCount = count;
      dominantSource = source;
    }
  }

  // 汇总针对「筛选后的全量结果」而非当前页，避免翻页时数字跳动
  const totals: RankingTotals = {
    repos: filtered.length,
    delta: filtered.reduce((sum, repo) => sum + (repo.delta ?? 0), 0),
    stars: filtered.reduce((sum, repo) => sum + repo.stars, 0),
    newRepos: newRepos.length,
    languages: languages.length,
  };

  return {
    items: page,
    total: withRanks.length,
    newRepos,
    languages,
    topics,
    owners,
    totals,
    deltaSources,
    deltaSource: dominantSource,
  };
}
