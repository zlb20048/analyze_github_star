import {
  getEarliestSnapshotDate,
  getRanksAt,
  getRepo,
  getSnapshotHistories,
  getSnapshotHistory,
  recordSnapshots,
  upsertRepos,
} from '../db';
import { RepoNotFoundError, fetchRepoDetail, searchRepos } from '../github/search';
import { fetchTrending } from '../github/trending';
import type {
  DashboardData,
  DeltaSource,
  RankedRepo,
  RankingDimension,
  RepoRecord,
  SnapshotPoint,
  TimeWindow,
  TrendingEntry,
} from '../types';
import { DIMENSIONS, TIME_WINDOWS, WINDOWS, daysAgo, isTimeWindow, todayUtc } from '../utils';
import {
  aggregateLanguages,
  aggregateOwners,
  aggregateTopics,
  computeDelta,
  matchesFilters,
  sortRanked,
} from './compute';

/**
 * 仪表盘数据组装层。
 *
 * 设计要点：
 * - 上游数据（Trending / Search）只负责「候选仓库」，增量语义统一交给 computeDelta；
 * - 任何上游失败都降级为空集合而不是抛错，保证 API 在断网/限流时仍返回 200；
 * - 快照写入逻辑与查询逻辑复用同一个候选池构造过程，避免命令行与接口口径不一致。
 */

/** 默认窗口：与 rankings spec 一致（未指定时为 weekly） */
const DEFAULT_WINDOW: TimeWindow = 'weekly';
/** 默认榜单维度 */
const DEFAULT_DIMENSION: RankingDimension = 'star-delta';
/** 默认返回条数 */
const DEFAULT_LIMIT = 20;
/** 单次查询允许的最大条数；超出时收敛而非报错（spec: limit=200 回显 50） */
const MAX_LIMIT = 50;
/**
 * all 窗口没有 Trending 榜单（Trending 只有日/周/月），
 * 用「star 数较高」的 Search 结果近似「全站热门样本」，并按 star 降序排序。
 */
const ALL_WINDOW_SEARCH_QUERY = 'stars:>=1000';
/** 单次快照最多写入的仓库数，避免一次事务写入过多行 */
const MAX_SNAPSHOT_REPOS = 100;
/** 仓库详情页历史曲线回看的天数（仅用于展示，不参与增量计算） */
const DETAIL_HISTORY_DAYS = 90;

/**
 * 查询参数非法。
 * 单独定义错误类型，API 层据此返回 400，而不是把用户输入问题当成 500。
 */
export class InvalidQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidQueryError';
  }
}

/**
 * 快照不可用：某个 window 的 Trending 与 Search 上游同时失败，没有任何可信数据来源。
 * 单独定义错误类型，API 层据此返回 503 而不是 500（这不是代码缺陷，是上游暂时不可达）；
 * 命令行据此设置非零退出码，避免 cron 把「全失败却静默成功」当成正常结果。
 */
export class SnapshotUnavailableError extends Error {
  /** 失败的 window，供调用方在日志/响应体中回显 */
  readonly window: TimeWindow;
  /** 失败时两条上游各自的状态，便于诊断 */
  readonly sources: { trending: boolean; search: boolean };

  constructor(window: TimeWindow, sources: { trending: boolean; search: boolean }) {
    super(`快照窗口 "${window}" 的 Trending 与 Search 上游均不可用`);
    this.name = 'SnapshotUnavailableError';
    this.window = window;
    this.sources = sources;
  }
}

/** 仪表盘查询参数；字段均为可选，未提供时使用默认值 */
export interface DashboardParams {
  window?: TimeWindow;
  dimension?: RankingDimension;
  language?: string;
  topic?: string;
  keyword?: string;
  limit?: number;
}

/**
 * 仪表盘返回体。
 * 在 DashboardData 基础上补充分页与来源摘要字段，
 * 这些字段属于接口层语义，不污染共享的数据模型。
 */
export interface DashboardResult extends DashboardData {
  /** 筛选后（截断前）的仓库总数 */
  total: number;
  /** 实际生效的条数上限 */
  limit: number;
  /** 窗口展示文案，供前端直接渲染 */
  windowLabel: string;
  /** 当前返回条目中最主要的增量来源，便于前端展示口径说明 */
  deltaSource: DeltaSource;
  /** 返回条目中各增量来源的计数，帮助前端提示「数据是否充足」 */
  deltaSources: Record<DeltaSource, number>;
}

/** 仓库详情：基础信息 + 窗口增量 + 历史快照序列 */
export interface RepoDetail {
  repo: RepoRecord;
  window: TimeWindow;
  history: SnapshotPoint[];
  delta: number | null;
  deltaSource: DeltaSource;
}

/** 一次快照写入的统计结果 */
export interface SnapshotResult {
  window: TimeWindow;
  date: string;
  /** 写入 repos 表的仓库数 */
  repos: number;
  /** 写入 snapshots/ranks 表的条数 */
  snapshots: number;
  /** 上游数据源是否成功，便于命令行输出诊断信息 */
  sources: { trending: boolean; search: boolean };
}

/** 候选池：仓库列表、Trending 增量索引与上游状态 */
interface RepoPool {
  repos: RepoRecord[];
  trending: Map<string, { delta: number | null; rank: number }>;
  /**
   * 仅出现在 Trending、未被 Search 结果合并过的仓库全名集合。
   * 这些仓库的 createdAt/pushedAt/license/topics/issues 都是占位值，
   * 写库时必须用 partial 语义，否则会把已有的真实元数据覆盖掉（P0-1）。
   */
  trendingOnlyFullNames: Set<string>;
  trendingOk: boolean;
  trendingStale: boolean;
  searchOk: boolean;
  searchStale: boolean;
  /** 两条上游都未成功过时为 null：表示「从未真正抓取到数据」，不能伪装成当前时间 */
  fetchedAt: string | null;
}

/**
 * 反序列化并校验 window 参数。
 * 之所以在 service 层也校验：命令行与测试可能直接调用 service，不能只依赖 API 层。
 */
function normaliseWindow(value?: string): TimeWindow {
  if (!value) return DEFAULT_WINDOW;
  if (!isTimeWindow(value)) {
    throw new InvalidQueryError(`非法 window "${value}"，合法值：${TIME_WINDOWS.join(', ')}`);
  }
  return value;
}

/** 反序列化并校验 dimension 参数 */
function normaliseDimension(value?: string): RankingDimension {
  if (!value) return DEFAULT_DIMENSION;
  if (!(DIMENSIONS as readonly string[]).includes(value)) {
    throw new InvalidQueryError(`非法 dimension "${value}"，合法值：${DIMENSIONS.join(', ')}`);
  }
  return value as RankingDimension;
}

/** 收敛 limit：非数字回退默认值，越界则截断到 [1, MAX_LIMIT] */
function normaliseLimit(value?: number): number {
  if (value == null || !Number.isFinite(value)) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.trunc(value), 1), MAX_LIMIT);
}

/** 清理筛选字符串：空白字符串视为未提供，避免 `language=` 误伤全部结果 */
function cleanFilter(value?: string): string | undefined {
  if (value == null) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * GitHub 查询限定词的值在包含空格/引号时必须加引号，
 * 否则搜索语法会把一个值拆成多个词导致结果为空。
 */
function quoteQualifier(value: string): string {
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '')}"` : value;
}

/**
 * 构造 Search 查询语句。
 * - 非 all 窗口：用 `created:>=N 天前` 获取窗口内新建仓库，作为增量榜的补充候选；
 * - all 窗口：用高 star 阈值获取全站热门样本；
 * - 语言/topic 直接下推到查询条件，减少无谓的 Search 配额消耗；
 * - keyword 不下推：GitHub 全文搜索语义与本地「全名/描述子串匹配」不同，
 *   统一在本地过滤可保证 API 行为与 spec 完全一致。
 */
function buildSearchQuery(
  window: TimeWindow,
  filters: { language?: string; topic?: string },
): string {
  const parts = [
    window === 'all' ? ALL_WINDOW_SEARCH_QUERY : `created:>=${daysAgo(WINDOWS[window].days)}`,
  ];
  if (filters.language) parts.push(`language:${quoteQualifier(filters.language)}`);
  if (filters.topic) parts.push(`topic:${quoteQualifier(filters.topic)}`);
  return parts.join(' ');
}

/**
 * 读取候选仓库池。
 * Trending 提供窗口增量与榜内名次，Search 提供更完整的元数据（createdAt/topics），
 * 两者按 fullName 合并；同名仓库优先保留 Search 的元数据，同时保留 Trending 的增量与名次。
 *
 * 两条上游**并行**发起：它们互不依赖，串行等待会让首屏耗时等于两者之和。
 * 实测本机经代理出网时单次 GitHub 往返可达 2~5s，串行就是 4~10s 的空转；
 * 并行后首屏耗时约等于较慢的那一条。用 allSettled 而非 all，
 * 保证一条失败时另一条仍能正常降级出结果，而不是被连带丢弃。
 */
async function loadRepoPool(
  window: TimeWindow,
  filters: { language?: string; topic?: string },
): Promise<RepoPool> {
  const trending = new Map<string, { delta: number | null; rank: number }>();
  let trendingEntries: TrendingEntry[] = [];
  let trendingOk = false;
  let trendingStale = false;
  let searchItems: RepoRecord[] = [];
  let searchOk = false;
  let searchStale = false;
  // 初始为 null：只有在某条上游真正成功返回后才有「抓取时间」这个概念，
  // 避免两条上游都失败时仍然伪装出一个 fetchedAt（P1-5）。
  let fetchedAt: string | null = null;

  // all 窗口没有 Trending 数据，直接跳过请求以节省一次网络往返；
  // 此时用 resolved null 占位，保持下面的并行结构不需要分叉。
  const trendingPromise =
    window === 'all'
      ? Promise.resolve(null)
      : fetchTrending(window).then(
          (result) => ({ ok: true as const, result }),
          (error: unknown) => ({ ok: false as const, error }),
        );
  const searchPromise = searchRepos({
    q: buildSearchQuery(window, filters),
    sort: 'stars',
    order: 'desc',
    perPage: 50,
  }).then(
    (result) => ({ ok: true as const, result }),
    (error: unknown) => ({ ok: false as const, error }),
  );

  const [trendingOutcome, searchOutcome] = await Promise.all([trendingPromise, searchPromise]);

  if (trendingOutcome) {
    if (trendingOutcome.ok) {
      const result = trendingOutcome.result;
      trendingEntries = result.value;
      trendingOk = true;
      trendingStale = result.stale;
      fetchedAt = result.fetchedAt;
      for (const entry of result.value) {
        trending.set(entry.repo.fullName, { delta: entry.delta, rank: entry.rank });
      }
    } else {
      // 上游不可用属于可预期降级，不能让整个仪表盘 500
      console.warn(`[service] Trending 获取失败（window=${window}）：`, trendingOutcome.error);
    }
  }

  if (searchOutcome.ok) {
    const result = searchOutcome.result;
    searchItems = result.value;
    searchOk = true;
    searchStale = result.stale;
    // 取较新的抓取时间，作为整体 updatedAt；两者都为 null 时保持 null
    if (fetchedAt === null || result.fetchedAt > fetchedAt) fetchedAt = result.fetchedAt;
  } else {
    console.warn(`[service] Search 获取失败（window=${window}）：`, searchOutcome.error);
  }

  const repoMap = new Map<string, RepoRecord>();
  for (const repo of searchItems) repoMap.set(repo.fullName, repo);
  const trendingOnlyFullNames = new Set<string>();
  for (const entry of trendingEntries) {
    const richer = repoMap.get(entry.repo.fullName);
    // 展开顺序保证 Search 字段覆盖 Trending 的占位值（如 createdAt=null、topics=[]）
    repoMap.set(entry.repo.fullName, richer ? { ...entry.repo, ...richer } : entry.repo);
    // 没有被 Search 结果合并过，说明这条记录的 createdAt/topics/issues 仍是占位值
    if (!richer) trendingOnlyFullNames.add(entry.repo.fullName);
  }

  return {
    repos: [...repoMap.values()],
    trending,
    trendingOnlyFullNames,
    trendingOk,
    trendingStale,
    searchOk,
    searchStale,
    fetchedAt,
  };
}

/** 新建仓库维度使用的 star 降序排序（并列时按全名升序，保证结果稳定） */
function sortByStarsDesc(items: RankedRepo[]): RankedRepo[] {
  return [...items].sort((a, b) => b.stars - a.stars || a.fullName.localeCompare(b.fullName));
}

/** 判断仓库是否在窗口内创建；createdAt 缺失时一律视为「非新建」 */
function isCreatedWithin(repo: RepoRecord, sinceDate: string): boolean {
  if (!repo.createdAt) return false;
  return repo.createdAt.slice(0, 10) >= sinceDate;
}

/** 计算两个 YYYY-MM-DD 之间的整天数差 */
function diffDays(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.round((end - start) / 86_400_000);
}

/**
 * 计算覆盖天数：最早快照当天算第 1 天。
 * 例如最早快照在 6 天前，覆盖天数为 7，恰好满足 weekly 窗口的差值条件。
 */
async function computeCoverageDays(): Promise<number> {
  const earliest = await getEarliestSnapshotDate();
  if (!earliest) return 0;
  return Math.max(1, diffDays(earliest, todayUtc()) + 1);
}

/**
 * 仪表盘统一入口：组装榜单、聚合、覆盖率与数据源状态。
 *
 * 流程：构造候选池 → 逐仓库计算增量 → 应用筛选 → 维度排序/聚合 → 分页。
 * 增量计算需要「窗口内」的快照，因此这里只读取窗口天数的历史，
 * 避免 computeDelta 拿到过老的最早快照而把 30 天增量误当成 7 天增量。
 */
export async function getDashboardData(params: DashboardParams = {}): Promise<DashboardResult> {
  const window = normaliseWindow(params.window);
  const dimension = normaliseDimension(params.dimension);
  const limit = normaliseLimit(params.limit);
  const filters = {
    language: cleanFilter(params.language),
    topic: cleanFilter(params.topic),
    keyword: cleanFilter(params.keyword),
  };

  const pool = await loadRepoPool(window, filters);
  // 只读取窗口范围内的历史：computeDelta 用「最早快照」做差，
  // 若把更早的快照也传进来，30 天的累计增量会被误当成 7 天增量。
  // all 窗口不计算增量，固定读 30 天仅用于 sources.snapshots 的展示统计。
  const historyDays = window === 'all' ? 30 : Math.max(WINDOWS[window].days, 1);

  // 快照点总数用于 sources.snapshots，反映本地历史积累程度
  let snapshotPoints = 0;
  // 一次性批量取回整池仓库的历史：逐个 getSnapshotHistory 在 Workers 上就是
  // 几十次到 D1 的往返，首屏会明显变慢（批读见 db.getSnapshotHistories）
  const historyMap = await getSnapshotHistories(
    pool.repos.map((repo) => repo.fullName),
    historyDays,
  );
  // 逐仓库计算增量：Trending 名次与 Search 元数据在 loadRepoPool 中已按 fullName 合并
  const ranked: RankedRepo[] = pool.repos.map((repo) => {
    const history = historyMap.get(repo.fullName) ?? [];
    snapshotPoints += history.length;
    const trend = pool.trending.get(repo.fullName);
    const { delta, source } = computeDelta(repo.stars, history, window, trend?.delta);
    return {
      ...repo,
      delta,
      deltaSource: source,
      trendRank: trend?.rank ?? null,
      rankDelta: null,
    };
  });

  // 统一「先算增量、后筛选、再聚合/排序」的顺序：
  // 增量只依赖单个仓库自身，与筛选无关，保持单一顺序可以让 totals 与各项聚合都来自同一份数据。
  const filtered = ranked.filter((repo) => matchesFilters(repo, filters));

  // 新建仓库维度：按 spec 要求按当前 star 降序，而不是按窗口增量
  let items = dimension === 'new-repos' ? sortByStarsDesc(filtered) : sortRanked(filtered, window);

  // newRepos 始终返回窗口内新建仓库（all 窗口没有「新建」语义，返回空数组）
  const newRepos =
    window === 'all' ? [] : sortByStarsDesc(filtered.filter((repo) => isCreatedWithin(repo, daysAgo(WINDOWS[window].days))));

  // new-repos 维度直接复用上面按窗口创建时间算出的 newRepos，
  // 保证「榜单 items」与「newRepos 卡片」展示的是同一批仓库、同一种 star 排序。
  if (dimension === 'new-repos') {
    items = newRepos;
  }

  // rankDelta 只在「没有任何筛选条件」时有意义：
  // 当前名次用的是筛选后 items 的下标，而历史名次来自未筛选的全局 ranks 表；
  // 一旦存在筛选，两者口径不可比，继续相减只会得到无意义的大数字（P1-6）。
  // 前端在 rankDelta 为 null 时显示「—」，因此这里不计算、直接留 null 即可。
  const hasAnyFilter = Boolean(filters.language || filters.topic || filters.keyword);
  if (dimension === 'star-delta' && window !== 'all' && !hasAnyFilter) {
    const previousDate = daysAgo(WINDOWS[window].days);
    // 一次取回上一同日整张榜的名次，避免逐条查询（同 getSnapshotHistories 的理由）
    const previousRanks = await getRanksAt(window, previousDate);
    items.forEach((item, index) => {
      const previousRank = previousRanks.get(item.fullName) ?? null;
      // 正数表示名次上升（例如上次第 14、本次第 10 → +4）
      item.rankDelta = previousRank == null ? null : previousRank - (index + 1);
    });
  }

  // total 是全量结果数，page 才是当前页；limit 已在入口处收敛，这里无需再次截断
  const total = items.length;
  const page = items.slice(0, limit);

  // 聚合口径必须与被展示的榜单同源：新星仓库维度只展示「窗口内新建」的仓库，
  // 若聚合仍按整个候选池计算，环形图会显示「语言分布」却统计了表格里没有的仓库。
  // 其它维度的 items 就是 filtered 的排序结果，两者等价。
  const aggregateBase = dimension === 'new-repos' ? items : filtered;
  const languages = aggregateLanguages(aggregateBase);
  const topics = aggregateTopics(aggregateBase);
  const owners = aggregateOwners(aggregateBase);

  // 增量来源计数基于实际返回的条目，前端据此提示「快照历史是否足够」
  const deltaSources: Record<DeltaSource, number> = { snapshot: 0, trending: 0, insufficient: 0 };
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

  // 汇总口径针对「筛选后的全量结果」而非当前页，避免翻页时总数跳动
  const totals = {
    repos: filtered.length,
    delta: filtered.reduce((sum, repo) => sum + (repo.delta ?? 0), 0),
    stars: filtered.reduce((sum, repo) => sum + repo.stars, 0),
    newRepos: newRepos.length,
    languages: languages.length,
  };

  return {
    window,
    dimension,
    items: page,
    newRepos,
    languages,
    topics,
    owners,
    totals,
    // pool.fetchedAt 为 null 时说明两条上游从未成功过，不能用当前时间伪装成「刚刚更新」，
    // 用空字符串表达「没有真实抓取时间」；前端据此与 degraded 一起渲染错误态（P1-5）。
    updatedAt: pool.fetchedAt ?? '',
    // 任一上游返回过期缓存即整体标记 stale，界面统一提示；
    // 注意 stale 的含义保持不变——它只回答「是否在用旧缓存」，不回答「是否完全没有数据」。
    stale: pool.trendingStale || pool.searchStale,
    // 两条上游都失败（包括缓存也救不回来）时才算 degraded：
    // 此时榜单是空的、updatedAt 也是空字符串，前端应展示错误与重试，而不是「实时但没数据」。
    degraded: !pool.trendingOk && !pool.searchOk,
    coverageDays: await computeCoverageDays(),
    sources: {
      trending: pool.trendingOk,
      search: pool.searchOk,
      snapshots: snapshotPoints,
    },
    total,
    limit,
    windowLabel: WINDOWS[window].label,
    deltaSource: dominantSource,
    deltaSources,
  };
}

/**
 * 详情补全的触发条件：库里完全没有该仓库，或记录明显是 Trending 占位数据
 * （Trending 页面不提供 createdAt/pushedAt，入库时留空）。
 * 只判断这两个字段而不是逐字段比较：它们为空基本等价于「这条记录没走完整 REST 抓取」。
 */
function needsDetailEnrichment(repo: RepoRecord | null): boolean {
  if (!repo) return true;
  return repo.createdAt === null || repo.pushedAt === null;
}

/**
 * 仓库详情。
 * 优先读本地 repos 表（离线也能用）；记录不完整（Trending 占位数据）时按需补一次
 * `GET /repos/{owner}/{repo}` 的权威详情并回写，否则抽屉里「创建于/最近推送/许可证」永远是未知。
 * 历史曲线回看 90 天，但增量只在窗口范围内计算，避免把长周期差值当成短周期增量。
 */
export async function getRepoDetail(fullName: string, windowParam?: string): Promise<RepoDetail | null> {
  const window = normaliseWindow(windowParam);
  let repo = await getRepo(fullName);

  if (needsDetailEnrichment(repo)) {
    try {
      const detail = await fetchRepoDetail(fullName);
      await upsertRepos([detail.value]);
      // 重新读库而不是直接用 detail：upsert 可能触发字段合并规则，以库内结果为准
      repo = (await getRepo(fullName)) ?? detail.value;
    } catch (error) {
      // 404 属于正常业务结果（上游没有这个仓库），不当作告警；其余失败打印出来便于排查
      if (!(error instanceof RepoNotFoundError)) {
        console.warn(`[service] 仓库详情补全失败（${fullName}）：`, error);
      }
      // 补全失败时，库里已有的 Trending 占位记录仍然可展示，细节缺失好过整个抽屉打不开
      if (!repo) return null;
    }
  }

  if (!repo) return null;

  const history = await getSnapshotHistory(fullName, DETAIL_HISTORY_DAYS);
  const scopedHistory =
    window === 'all'
      ? []
      : history.filter((point) => point.date >= daysAgo(WINDOWS[window].days));
  const { delta, source } = computeDelta(repo.stars, scopedHistory, window, null);

  return { repo, window, history, delta, deltaSource: source };
}

/**
 * 读取仓库历史快照序列，供 /api/history 与详情页趋势图使用。
 * 无快照时返回空数组而不是 null：调用方（含 API 层）可以统一按「暂无历史」处理，
 * 无需再区分「仓库不存在」与「仓库存在但尚未采集」两种状态。
 */
export async function getRepoHistory(fullName: string, days = 30): Promise<SnapshotPoint[]> {
  return getSnapshotHistory(fullName, days);
}

/**
 * 按 window 分别记录正在执行的快照任务，避免重复写入。
 * 必须按 window 隔离（而不是单个共享变量）：否则 weekly 执行期间触发的 monthly 请求
 * 会直接复用 weekly 的 Promise，monthly 从未真正写入却被报告为成功（P1-3）。
 */
const snapshotInFlight = new Map<TimeWindow, Promise<SnapshotResult>>();

/**
 * 抓取当前榜单并写入 repos/snapshots/ranks。
 * 并发调用（同一 window）会复用同一个 Promise（进程内防重入）；
 * 不同 window 之间互不影响；跨进程并发由 SQLite 的主键幂等写入兜底。
 */
export async function fetchAndPersistSnapshot(window: TimeWindow = DEFAULT_WINDOW): Promise<SnapshotResult> {
  if (!isTimeWindow(window)) {
    throw new InvalidQueryError(`非法 window "${window}"，合法值：${TIME_WINDOWS.join(', ')}`);
  }
  const existing = snapshotInFlight.get(window);
  if (existing) return existing;

  const run = runSnapshot(window);
  snapshotInFlight.set(window, run);
  // 用 then 而非 finally，避免任务失败时产生未处理的 Promise rejection
  void run.then(
    () => {
      if (snapshotInFlight.get(window) === run) snapshotInFlight.delete(window);
    },
    () => {
      if (snapshotInFlight.get(window) === run) snapshotInFlight.delete(window);
    },
  );
  return run;
}

/** 执行一次快照写入（不含锁逻辑） */
async function runSnapshot(window: TimeWindow): Promise<SnapshotResult> {
  const pool = await loadRepoPool(window, {});

  // 两条上游同时失败时没有任何可信数据：继续往下跑只会以「0 条仓库」的假成功收场，
  // 且会让前端把当天标记为已快照、不再重试。必须显式失败，交给调用方处理（P1-4）。
  if (!pool.trendingOk && !pool.searchOk) {
    throw new SnapshotUnavailableError(window, { trending: pool.trendingOk, search: pool.searchOk });
  }

  // 快照只需要名次口径：用 Trending 增量（或 star）排序，无需读取历史快照。
  // 传空数组是有意为之——若读历史，computeDelta 会用旧快照算差值，
  // 而快照的用途正是为「明天」积累差值基准，不能自己消费自己。
  const ranked: RankedRepo[] = pool.repos.map((repo) => {
    const trend = pool.trending.get(repo.fullName);
    const { delta, source } = computeDelta(repo.stars, [], window, trend?.delta);
    return {
      ...repo,
      delta,
      deltaSource: source,
      trendRank: trend?.rank ?? null,
      rankDelta: null,
    };
  });

  const sorted = sortRanked(ranked, window).slice(0, MAX_SNAPSHOT_REPOS);
  const date = todayUtc();

  // 按来源拆分写入：Trending 专属仓库缺少 createdAt/pushedAt/license/topics/issues 等字段，
  // 必须用 partial 语义写入，否则占位值会覆盖已有的真实元数据（P0-1）；
  // 其余仓库（来自 Search，或 Trending+Search 都命中、已被 Search 字段覆盖）数据完整，照常全量写入。
  const trendingOnlyRepos = pool.repos.filter((repo) => pool.trendingOnlyFullNames.has(repo.fullName));
  const enrichedRepos = pool.repos.filter((repo) => !pool.trendingOnlyFullNames.has(repo.fullName));
  if (trendingOnlyRepos.length > 0) await upsertRepos(trendingOnlyRepos, { partial: true });
  if (enrichedRepos.length > 0) await upsertRepos(enrichedRepos);

  await recordSnapshots(
    date,
    window,
    sorted.map((repo, index) => ({
      fullName: repo.fullName,
      stars: repo.stars,
      forks: repo.forks,
      issues: repo.issues,
      rank: index + 1,
    })),
  );

  return {
    window,
    date,
    repos: pool.repos.length,
    snapshots: sorted.length,
    sources: { trending: pool.trendingOk, search: pool.searchOk },
  };
}

/**
 * 校验 POST /api/snapshot 请求是否同源。
 *
 * 放在 service 层而不是 route 内联，是为了绕开 vitest 对 `@/` 别名的解析限制，
 * 让这段安全逻辑可以独立写单测（route.ts 本身在当前 vitest 配置下无法被直接 import）。
 *
 * 规则：
 * - 带 Origin 头且其 host 与当前请求 host 不一致 → 视为跨站请求，拒绝；
 * - 不带 Origin 头（curl、cron、服务端脚本等非浏览器调用）→ 放行，不引入 CSRF token 依赖。
 */
export function isSameOriginRequest(headers: Headers): boolean {
  const origin = headers.get('origin');
  if (!origin) return true;

  const host = headers.get('host');
  if (!host) return false;

  try {
    return new URL(origin).host === host;
  } catch {
    // Origin 头格式非法，保守地当作跨站请求处理
    return false;
  }
}
