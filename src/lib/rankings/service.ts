import {
  getEarliestSnapshotDate,
  getLatestDeltaRanks,
  getRankedSnapshotForDate,
  getRanksAt,
  getRepo,
  getRepos,
  getSnapshotHistories,
  getSnapshotHistory,
  recordSnapshots,
  upsertRepos,
} from '../db';
import { RepoNotFoundError, fetchRepoDetail, searchRepos } from '../github/search';
import { fetchTrending } from '../github/trending';
import { isProductionRuntime } from '../runtime-env';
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
import { buildRanking, needsRankDelta } from './build-ranking';
import { computeDelta, matchesFilters, sortRanked } from './compute';
import { UNIVERSE_TOP_N, refreshUniverse, type UniverseResult } from './universe';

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

/** 筛选参数最大长度（去除首尾空白后计数），与 route 预校验共用同一上限 */
export const MAX_FILTER_LENGTH = 64;

/**
 * 各筛选参数允许的字符集。
 *
 * 为什么要在 service 层也校验：language/topic 会被拼进 GitHub Search 查询串，
 * 任意符号可能破坏查询语法或制造无意义缓存 key；keyword 虽然只在本地匹配，
 * 同样不应允许控制字符/引号等异常输入进入请求链路。规则放在 service，
 * 保证 API、命令行与测试直接调用时口径一致。
 */
const FILTER_PATTERNS = {
  // GitHub 语言名：允许 Unicode 字母数字与 C++/C#/Objective-C/Jupyter Notebook 等常见符号
  language: /^[\p{L}\p{N} .+#_-]+$/u,
  // GitHub topic：小写字母数字与连字符，首字符必须是字母或数字
  topic: /^[A-Za-z0-9][A-Za-z0-9-]*$/,
  // 关键词：允许常见仓库名/描述字符（含 / . _ + # @ -），拒绝引号、分号、控制字符等
  keyword: /^[\p{L}\p{N} ._+#@\/-]+$/u,
} as const;

type FilterName = keyof typeof FILTER_PATTERNS;

/**
 * 快照后元数据补全的默认单次请求上限。
 *
 * 从 60 降到 10：Cron 一次触发会串行跑 daily/weekly/monthly 三个窗口，
 * 每个窗口都补 60 个详情请求会叠加成 180 次外部请求，逼近 Workers 子请求
 * 与执行时长上限；小批量把风险压到每窗口最多 10 次，剩余留待后续快照补全。
 */
export const ENRICH_DEFAULT_LIMIT = 10;
/** 补全并发上限：适度并发缩短耗时，同时不超过上游既有的并发保护边界 */
const ENRICH_CONCURRENCY = 3;
/** 单次快照补全的总时间预算（毫秒）：耗尽后停止发起新请求，不影响已写入的快照 */
const ENRICH_TIME_BUDGET_MS = 8_000;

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

/**
 * 历史快照视图不支持 `all` 窗口。
 *
 * 为什么不能复用 SnapshotDateNotFoundError：历史快照只落库 daily/weekly/monthly
 * （Cron 不采集 all），把 `date + window=all` 当成「该日期没有快照」会让用户误以为
 * 换一天就能看，实际任何一天都不支持；这是查询语义错误，API 应映射 400 而非 404。
 */
export class HistoricalAllWindowUnsupportedError extends Error {
  constructor() {
    super('历史快照不支持「全部时间（all）」窗口，请选择 daily、weekly 或 monthly');
    this.name = 'HistoricalAllWindowUnsupportedError';
  }
}

/**
 * 请求的历史日期没有任何快照数据。
 * API 层据此返回 404（日期合法但从未采集），与「参数非法」（400）区分开。
 */
export class SnapshotDateNotFoundError extends Error {
  /** 请求的 UTC 日期，便于 API 层在响应体中回显 */
  readonly date: string;

  constructor(date: string) {
    super(`日期 ${date} 没有快照`);
    this.name = 'SnapshotDateNotFoundError';
    this.date = date;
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
  /** 快照后元数据补全的统计；补全失败不影响本次快照的成功语义 */
  enriched: EnrichmentResult;
  /**
   * 追踪池刷新结果；请求未开启 universe 时为 null。
   * 追踪池失败不会让快照失败，因此这里是「可空结果」而不是异常。
   */
  universe: UniverseResult | null;
}

/** 快照后元数据补全的统计结果 */
export interface EnrichmentResult {
  /** 实际发起补全请求的仓库数（不超过单次请求上限） */
  attempted: number;
  /** 成功拉取详情并回写 repos 的仓库数 */
  succeeded: number;
  /** 补全失败的仓库数（404、限流、超时等），只记录不抛出 */
  failed: number;
  /**
   * 符合补全条件但本次未发起请求的仓库数：
   * 包含超出单次上限的部分，以及时间预算耗尽时未处理的部分。
   */
  skipped: number;
  /**
   * 是否因时间预算耗尽提前停止。
   * true 表示在单次上限内仍有候选没来得及发起；false 表示只是正常的「达到上限」或全部处理完。
   */
  budgetExhausted: boolean;
}

/** enrichMissingMetadata 的可选运行参数（主要用于测试注入时钟与预算） */
export interface EnrichmentOptions {
  /** 并发上限，默认 3，收敛到 [1, 10] */
  concurrency?: number;
  /** 总时间预算（毫秒），默认 8000 */
  timeBudgetMs?: number;
  /** 可注入时钟，便于单测确定性验证时间预算耗尽 */
  now?: () => number;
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
  /**
   * 来自每日追踪池的预计算增量：fullName -> delta。
   * 这些仓库不再逐条读取快照历史，增量直接使用数据库预计算结果，
   * 避免把上千个追踪池仓库全部拉进快照历史查询。
   */
  precomputed: Map<string, number>;
  /** 合并进候选池的追踪池仓库全名，用于响应里的 universeTracked 标记 */
  universeFullNames: Set<string>;
  /** 合并进候选池的追踪池条目数 */
  universeCount: number;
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
 * 校验单个筛选参数：先清理空白，再检查长度与字符集；非法直接抛 InvalidQueryError（API 层转 400）。
 * 校验发生在任何 DB/上游调用之前，避免非法输入消耗配额或污染缓存 key。
 */
function validateFilter(name: FilterName, value?: string): string | undefined {
  const cleaned = cleanFilter(value);
  if (cleaned === undefined) return undefined;
  if (cleaned.length > MAX_FILTER_LENGTH) {
    throw new InvalidQueryError(`非法 ${name}：长度不能超过 ${MAX_FILTER_LENGTH} 个字符`);
  }
  if (!FILTER_PATTERNS[name].test(cleaned)) {
    throw new InvalidQueryError(`非法 ${name}：包含不允许的字符`);
  }
  return cleaned;
}

/** 统一校验三个筛选参数，实时与历史查询共用同一规则，防止两套口径漂移 */
function normaliseFilters(params: DashboardParams): {
  language?: string;
  topic?: string;
  keyword?: string;
} {
  return {
    language: validateFilter('language', params.language),
    topic: validateFilter('topic', params.topic),
    keyword: validateFilter('keyword', params.keyword),
  };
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
 * 追踪池增量榜允许的最大陈旧天数：只接受「昨天或今天」的预计算。
 * 更旧的数据意味着刷新链路已经断了几天，继续合并会把过期增量当成当前榜单展示。
 */
const UNIVERSE_FRESHNESS_DAYS = 1;

/** 追踪池合并结果；只包含成功并入候选池的仓库 */
interface UniverseMerge {
  precomputed: Map<string, number>;
  universeFullNames: Set<string>;
}

/**
 * 把最新一天的追踪池增量榜并入候选池。
 *
 * 合并规则（design.md 决策五）：
 * - 只补候选池里没有的仓库，Trending/Search 已有条目保留实时 star 与官方增量；
 * - 增量直接使用预计算值，deltaSource 由调用方固定为 snapshot；
 * - 增量榜超过新鲜度（早于昨天 UTC）或读表/回读元数据失败时整体跳过并警告，
 *   让榜单退回旧的「纯 Trending/Search」行为，而不是 500；
 * - all 窗口没有窗口增量语义，不合并。
 */
async function mergeUniversePool(
  window: TimeWindow,
  repoMap: Map<string, RepoRecord>,
): Promise<UniverseMerge> {
  const empty: UniverseMerge = { precomputed: new Map(), universeFullNames: new Set() };
  if (window === 'all') return empty;

  const freshAfter = daysAgo(UNIVERSE_FRESHNESS_DAYS);
  try {
    const latest = await getLatestDeltaRanks(window, UNIVERSE_TOP_N);
    if (!latest.date || latest.rows.length === 0) return empty;
    if (latest.date < freshAfter) {
      console.warn(
        `[service] 追踪池增量榜已过期（最新 ${latest.date}，要求不早于 ${freshAfter}），本次不合并`,
      );
      return empty;
    }

    // 只补池中不存在的仓库：同名条目可能来自 Trending（有实时增量与名次），不能被预计算值覆盖
    const missing = latest.rows.filter((row) => !repoMap.has(row.fullName));
    if (missing.length === 0) return empty;

    const stored = await getRepos(missing.map((row) => row.fullName));
    const storedMap = new Map(stored.map((repo) => [repo.fullName, repo]));
    const precomputed = new Map<string, number>();
    const universeFullNames = new Set<string>();
    let skipped = 0;

    // 先完成所有可能失败的读取，再统一修改 repoMap，避免半途失败留下不一致的候选池
    for (const row of missing) {
      const repo = storedMap.get(row.fullName);
      if (!repo) {
        // repos 表缺少元数据时不构造残缺条目；下一次追踪池刷新会重新 upsert
        skipped += 1;
        continue;
      }
      repoMap.set(row.fullName, repo);
      precomputed.set(row.fullName, row.delta);
      universeFullNames.add(row.fullName);
    }
    if (skipped > 0) {
      console.warn(`[service] 追踪池有 ${skipped} 条仓库缺少库内元数据，本次跳过合并`);
    }

    return { precomputed, universeFullNames };
  } catch (error) {
    console.warn(`[service] 读取追踪池增量榜失败（window=${window}），本次不合并：`, error);
    return empty;
  }
}

/**
 * 读取候选仓库池。
 * Trending 提供窗口增量与榜内名次，Search 提供更完整的元数据（createdAt/topics），
 * 两者按 fullName 合并；同名仓库优先保留 Search 的元数据，同时保留 Trending 的增量与名次。
 * 最后再并入每日追踪池：只补池中没有的仓库，并把它们的增量标记为预计算值。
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

  // 用库内记录回填 Trending 占位字段。
  // 快照后的 enrichMissingMetadata 已经把详情写进 repos 表，但候选池是按上游
  // 实时响应现拼的：Trending 没有 createdAt/pushedAt/license/topics，直接用池里的
  // 空值会让榜单里这些仓库长期显示「元数据缺失」（年龄散点图被排除、主题筛选漏配），
  // 补全就白做了。只对确实是占位来源的仓库读一次批量查询，代价可控。
  if (trendingOnlyFullNames.size > 0) {
    const stored = await getRepos([...trendingOnlyFullNames]);
    for (const row of stored) {
      const current = repoMap.get(row.fullName);
      if (current) repoMap.set(row.fullName, fillFromStored(current, row));
    }
  }

  // 追踪池放在最后合并：它只能补缺失仓库，不能覆盖 Trending/Search 的实时口径
  const universeMerge = await mergeUniversePool(window, repoMap);

  return {
    repos: [...repoMap.values()],
    trending,
    trendingOnlyFullNames,
    trendingOk,
    trendingStale,
    searchOk,
    searchStale,
    fetchedAt,
    precomputed: universeMerge.precomputed,
    universeFullNames: universeMerge.universeFullNames,
    universeCount: universeMerge.precomputed.size,
  };
}

/**
 * 把库内已补全的元数据回填到上游返回的记录上。
 *
 * 只填空缺字段（创建时间、最近推送、许可证、主题、issue 数），不覆盖上游给的值：
 * star/fork 由 Trending 实时给出，比库内快照新；description 等文本以搜索接口为准。
 * 这样即使补全数据是几分钟前写入的，也不会让榜单出现回退。
 */
function fillFromStored(repo: RepoRecord, stored: RepoRecord): RepoRecord {
  return {
    ...repo,
    createdAt: repo.createdAt ?? stored.createdAt,
    pushedAt: repo.pushedAt ?? stored.pushedAt,
    license: repo.license ?? stored.license,
    // 空数组表示「上游没给」，不是「确实没有主题」，因此只有库里有时才替换
    topics: repo.topics.length > 0 ? repo.topics : stored.topics,
    // Trending 缺少 issue 数时会被当成 0，同样用库内非零值补齐
    issues: repo.issues > 0 ? repo.issues : stored.issues,
  };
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
 * 把候选池的「当前值」合并为当天的快照点。
 *
 * 为什么需要：快照写 `ranks` 发生在落库之前，若只读数据库里的既有历史，今天的值
 * 尚未入库——daily 窗口仅有昨天一个点时 `history.length === 1`，`computeDelta`
 * 会回退到 Trending 官方增量；但落库后实时查询读到 [昨天, 今天] 两点会改用快照
 * 差值，导致当日 `ranks` 与实时榜单顺序不一致（P1-1）。提前把当天点补进历史，
 * 写前计算就等价于写后实时会看到的历史。
 *
 * 若历史里已有同一天的点（同日重跑），用本次当前值替换，避免重复日期干扰判据。
 */
function mergeCurrentSnapshotPoint(
  history: SnapshotPoint[],
  current: SnapshotPoint,
): SnapshotPoint[] {
  const rest = history.filter((point) => point.date !== current.date);
  return [...rest, current].sort((a, b) => a.date.localeCompare(b.date));
}

/** rankPoolRepos 的可选口径参数 */
interface RankPoolOptions {
  /**
   * 是否把候选池当前值作为「当天快照点」补入历史。
   * 仅快照写 `ranks` 路径为 true；实时路径必须为 false（实时读到的就是已落库历史）。
   */
  includeCurrentSnapshot?: boolean;
  /** 当前快照日期；仅在 includeCurrentSnapshot=true 时使用，缺省取 todayUtc() */
  currentDate?: string;
}

/**
 * 计算候选池中每个仓库的窗口增量与 Trend 名次信息。
 *
 * 实时榜单与快照写 `ranks` 必须共用这一实现：两者若各自计算口径（例如快照只看
 * Trending 官方增量、实时优先快照差值），同一份数据下实时顺序与当日 `ranks`
 * 顺序就会不一致，后续 `rankDelta` 全部失真（P1-1）。
 *
 * 只读取窗口范围内的历史：`computeDelta` 用「最早快照」做差，若把更早的快照也
 * 传进来，30 天的累计增量会被误当成 7 天增量；all 窗口不计算增量，固定读 30 天
 * 仅用于 `sources.snapshots` 的展示统计。
 *
 * @param options 快照路径传 includeCurrentSnapshot=true 把今天的当前值补入历史（P1-1）
 * @returns ranked 保留候选池原顺序（排序由调用方决定）；snapshotPoints 为参与
 *   增量计算而读到的已落库快照点总数，供实时响应的 `sources.snapshots` 展示
 */
async function rankPoolRepos(
  pool: RepoPool,
  window: TimeWindow,
  options: RankPoolOptions = {},
): Promise<{ ranked: RankedRepo[]; snapshotPoints: number }> {
  const { includeCurrentSnapshot = false } = options;
  const currentDate = includeCurrentSnapshot ? (options.currentDate ?? todayUtc()) : null;
  const historyDays = window === 'all' ? 30 : Math.max(WINDOWS[window].days, 1);
  // 追踪池条目的增量已预计算，不再读取它们的历史：
  // 上千个仓库的全量历史既占内存又增加 D1 往返，且预计算结果与 computeDelta 的窗口判据一致。
  const historyNames = pool.repos
    .filter((repo) => !pool.precomputed.has(repo.fullName))
    .map((repo) => repo.fullName);
  // 一次性批量取回整池仓库的历史：逐个 getSnapshotHistory 在 Workers 上就是
  // 几十次到 D1 的往返，首屏会明显变慢（批读见 db.getSnapshotHistories）
  const historyMap = await getSnapshotHistories(historyNames, historyDays);

  // 快照点总数用于 sources.snapshots，反映本地历史积累程度（只统计已落库的点）
  let snapshotPoints = 0;
  // 逐仓库计算增量：Trending 名次与 Search 元数据在 loadRepoPool 中已按 fullName 合并
  const ranked: RankedRepo[] = pool.repos.map((repo) => {
    const trend = pool.trending.get(repo.fullName);
    const precomputed = pool.precomputed.get(repo.fullName);
    let delta: number | null;
    let source: DeltaSource;
    if (precomputed !== undefined) {
      // 追踪池增量：口径与「快照差值」一致，因此对前端仍标记为 snapshot
      delta = precomputed;
      source = 'snapshot';
    } else {
      const storedHistory = historyMap.get(repo.fullName) ?? [];
      snapshotPoints += storedHistory.length;
      // 快照路径：把本次当前值视为今天的快照点，使写前计算与写后实时口径一致
      const history = currentDate
        ? mergeCurrentSnapshotPoint(storedHistory, {
            date: currentDate,
            stars: repo.stars,
            forks: repo.forks,
            issues: repo.issues,
          })
        : storedHistory;
      ({ delta, source } = computeDelta(repo.stars, history, window, trend?.delta));
    }
    return {
      ...repo,
      delta,
      deltaSource: source,
      trendRank: trend?.rank ?? null,
      rankDelta: null,
    };
  });

  return { ranked, snapshotPoints };
}

/**
 * 仪表盘统一入口：组装榜单、聚合、覆盖率与数据源状态。
 *
 * 流程：构造候选池 → 逐仓库计算增量 → 应用筛选 → 维度排序/聚合 → 分页。
 * 增量计算需要「窗口内」的快照，由 rankPoolRepos 统一完成（与快照名次共用）。
 */
export async function getDashboardData(params: DashboardParams = {}): Promise<DashboardResult> {
  const window = normaliseWindow(params.window);
  const dimension = normaliseDimension(params.dimension);
  const limit = normaliseLimit(params.limit);
  // 在读取任何数据之前校验筛选参数，非法输入直接 400 且不触发上游请求（P1-6c）
  const filters = normaliseFilters(params);

  const pool = await loadRepoPool(window, filters);
  // 与快照写 ranks 共用同一套候选池增量计算，保证同一数据下顺序一致（P1-1）
  const { ranked, snapshotPoints } = await rankPoolRepos(pool, window);

  // 统一「先算增量、后筛选、再聚合/排序」的顺序：
  // 增量只依赖单个仓库自身，与筛选无关，保持单一顺序可以让 totals 与各项聚合都来自同一份数据。
  const filtered = ranked.filter((repo) => matchesFilters(repo, filters));

  // 排名口径（排序字段、窗口内新建、名次变化、聚合基数、来源归纳）是纯函数，
  // 放在 build-ranking 层便于单测；这里只负责判断要不要多打一次历史名次查询。
  const hasAnyFilter = Boolean(filters.language || filters.topic || filters.keyword);
  const previousRanks = needsRankDelta(dimension, window, hasAnyFilter)
    ? // 一次取回上一同日整张榜的名次，避免逐条查询（同 getSnapshotHistories 的理由）
      await getRanksAt(window, daysAgo(WINDOWS[window].days))
    : null;

  const ranking = buildRanking({
    window,
    dimension,
    limit,
    filtered,
    hasAnyFilter,
    previousRanks,
    // 实时 New-repos 以当前 UTC 日期为锚点；历史路径另行传所选日期
    anchorDate: todayUtc(),
  });

  return {
    window,
    dimension,
    // 榜单部分（items/total/聚合/totals/来源归纳）整体来自纯函数层，这里不再逐字段搬运
    ...ranking,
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
    // 实时路径明确声明不是历史视图，前端无需猜测字段缺失的含义
    historical: false,
    snapshotDate: null,
    // 以「过滤后的榜单」为准：追踪池条目可能被语言/主题/关键词全部筛掉，
    // 这时不应提示用户榜单里混入了快照口径的数据
    universeTracked: filtered.some((repo) => pool.universeFullNames.has(repo.fullName)),
    sources: {
      trending: pool.trendingOk,
      search: pool.searchOk,
      snapshots: snapshotPoints,
    },
    limit,
    windowLabel: WINDOWS[window].label,
  };
}

/**
 * 校验历史日期：必须是 `YYYY-MM-DD`、真实存在的日历日期，且不晚于今天（UTC）。
 *
 * 之所以在 service 层校验而不只依赖 route：命令行、测试与未来的调用方都可能
 * 直接调用 service；把规则收在这里可以保证所有入口口径一致。
 * 用「解析后再格式化回字符串」的方式识别 2026-02-31 这类会被 Date 自动进位的日期。
 */
function normaliseSnapshotDate(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new InvalidQueryError(`非法 date "${value}"，格式必须为 YYYY-MM-DD`);
  }
  const parsed = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) {
    throw new InvalidQueryError(`非法 date "${value}"，不是真实存在的日历日期（格式 YYYY-MM-DD）`);
  }
  if (value > todayUtc()) {
    throw new InvalidQueryError(`非法 date "${value}"，不能晚于今天（UTC，格式 YYYY-MM-DD）`);
  }
  return value;
}

/** 历史模式下仓库元数据缺失时，用当日快照值构造最小可用记录 */
function buildMinimalRepo(row: {
  fullName: string;
  stars: number;
  forks: number;
  issues: number;
}): RepoRecord {
  const [owner, name] = row.fullName.split('/');
  // fullName 正常形如 owner/name；极端脏数据下退回整串，避免产生 undefined 字段
  const ownerName = owner || row.fullName;
  return {
    fullName: row.fullName,
    owner: ownerName,
    name: name || row.fullName,
    description: null,
    language: null,
    stars: row.stars,
    forks: row.forks,
    issues: row.issues,
    createdAt: null,
    pushedAt: null,
    license: null,
    topics: [],
    url: `https://github.com/${row.fullName}`,
    avatarUrl: `https://github.com/${ownerName}.png`,
  };
}

/**
 * 历史快照榜单：返回某个 UTC 自然日已落库的名次与当日 star/fork/issue。
 *
 * 与实时查询的关键差异：
 * - star/fork/issue 与名次全部取自当天快照，而不是上游此刻的值；
 * - 只有一天的数据点，无法计算任何窗口增量，因此 delta 恒为 null、
 *   deltaSource 恒为 insufficient；
 * - 维度/筛选/limit 仍然复用 buildRanking 与 matchesFilters，保证聚合/totals 口径
 *   与实时查询一致，不会出现两套规则各自演化。
 *
 * 排序口径：历史模式下所有 delta 都是 null，`sortRanked` 会自然退回到「star 降序，
 * 并列按 fullName 升序」——这正是 spec 要求的「star-delta 维度按当日 star 降序」，
 * 因此这里不需要再显式排一次。
 *
 * 元数据（description/language/topics/createdAt）来自 `repos` 表的**当前值**，
 * 这是已接受的时间错配：为历史元数据单独建表会让存储成倍增长，而语言/topics 极少变化。
 *
 * @throws InvalidQueryError 日期格式非法、不是真实日期或晚于今天
 * @throws HistoricalAllWindowUnsupportedError 历史视图请求了不支持的 `all` 窗口
 * @throws SnapshotDateNotFoundError 该日期没有任何已落库的快照
 */
export async function getHistoricalDashboardData(
  params: DashboardParams & { date: string },
): Promise<DashboardResult> {
  const window = normaliseWindow(params.window);
  const dimension = normaliseDimension(params.dimension);
  const limit = normaliseLimit(params.limit);
  const date = normaliseSnapshotDate(params.date);
  const filters = normaliseFilters(params);

  // 必须在读取快照表之前判定：历史 all 是「窗口不支持」而非「该日无快照」，
  // 即使该日期没有任何快照，也应返回可解释的 400 而不是误导性的 404。
  if (window === 'all') {
    throw new HistoricalAllWindowUnsupportedError();
  }

  const rows = await getRankedSnapshotForDate(window, date);
  if (rows.length === 0) {
    throw new SnapshotDateNotFoundError(date);
  }

  // 历史榜单只存名次与数值，展示所需的元数据从 repos 表批量补齐
  const repoMap = new Map(
    (await getRepos(rows.map((row) => row.fullName))).map((repo) => [repo.fullName, repo]),
  );

  const ranked: RankedRepo[] = rows.map((row) => {
    const meta = repoMap.get(row.fullName);
    // 元数据以当前 repos 表为准，但 star/fork/issue 必须覆盖成当日快照值，
    // 否则历史榜单会显示今天的数值。
    const base: RepoRecord = meta
      ? { ...meta, stars: row.stars, forks: row.forks, issues: row.issues }
      : buildMinimalRepo(row);
    return {
      ...base,
      delta: null,
      deltaSource: 'insufficient',
      trendRank: null,
      rankDelta: null,
    };
  });

  const filtered = ranked.filter((repo) => matchesFilters(repo, filters));
  const hasAnyFilter = Boolean(filters.language || filters.topic || filters.keyword);

  // previousRanks 固定为 null：历史视图不提供不同日期之间的名次变化，
  // rankDelta 已在上面统一置 null。
  const ranking = buildRanking({
    window,
    dimension,
    limit,
    filtered,
    hasAnyFilter,
    previousRanks: null,
    // 历史 new-repos 必须以所选快照日期为锚点，而不是今天（P1-3）
    anchorDate: date,
  });

  return {
    window,
    dimension,
    ...ranking,
    // 历史快照不会有更细的抓取时间，用日期零点表达「这是某天的数据」
    updatedAt: `${date}T00:00:00.000Z`,
    // 历史数据来自本地快照，没有「上游缓存过期」的概念
    stale: false,
    degraded: false,
    coverageDays: await computeCoverageDays(),
    historical: true,
    snapshotDate: date,
    // 历史榜严格来自当日 ranks 表，不合并追踪池，也不会有预计算增量
    universeTracked: false,
    // 历史查询的「来源」是本地快照。trending/search 置 true 是刻意的取舍：
    // 前端的 degraded/上游不可用判断只认这两个布尔值，若置 false 会把
    // 「历史视图」误判成「上游故障」。真正表达数据量的是 snapshots 字段。
    sources: { trending: true, search: true, snapshots: rows.length },
    limit,
    windowLabel: WINDOWS[window].label,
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
 * 为单条补全请求加上「剩余预算」超时保护。
 *
 * 为什么不能只靠 fetchRepoDetail 内部超时：它单次最坏会等待 15 秒（软超时 12s + 硬超时 3s），
 * 超过补全阶段 8 秒总预算后即使底层请求还挂着，也必须及时释放调用方，否则
 * Cron 单个窗口仍可能被拖到 Workers 执行时长上限。用 Promise.race 独立计时，
 * 无论底层 Promise 之后如何落定都不会阻塞快照响应。
 */
async function fetchRepoDetailWithBudget(
  fullName: string,
  remainingMs: number,
): Promise<Awaited<ReturnType<typeof fetchRepoDetail>>> {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    throw new Error('元数据补全时间预算耗尽');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fetchRepoDetail(fullName),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`元数据补全请求超出剩余预算（${Math.round(remainingMs)}ms）`)),
          remainingMs,
        );
      }),
    ]);
  } finally {
    // 成功或失败后都要清掉计时器，避免测试进程/Worker 残留定时句柄
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 快照后批量补全缺失的仓库元数据。
 *
 * 背景：Trending 页面不提供 createdAt/pushedAt/license/topics，这类仓库入库后
 * 图表（年龄散点、语言/主题聚合）长期残缺；此前的补全只在用户点开详情时触发，
 * 没人点的仓库永远补不上。这里在每日快照后主动补一次，让数据完整度随时间收敛。
 *
 * 实现约束（P1-7）：
 * - 只挑缺少 createdAt 或 pushedAt 的仓库，已有完整元数据的绝不请求上游；
 * - 单次请求数不超过 `limit`（默认 10），并发不超过 3，避免 Cron 三窗口串行时
 *   叠加大量外部请求逼近 Workers 子请求/时长上限；
 * - 受总时间预算约束（默认 8 秒）：预算耗尽后停止领取新候选，进行中的请求按
 *   剩余预算超时，未处理的候选计入 `skipped` 并置 `budgetExhausted=true`；
 *   预算只包裹 `fetchRepoDetail` 上游请求，不含 `upsertRepos` 写库——后者是 D1
 *   本地单行写入、不产生外部等待，拼进 Promise.race 可能在写入成功后因预算边界
 *   被误判为失败；也不向 `fetchRepoDetail` 透传 AbortSignal（EnvHttpProxyAgent 对
 *   AbortSignal 支持不完整，底层已有独立硬超时，race 已保证主流程不被挂起拖住）；
 * - 单条失败（RepoNotFoundError、限流、超时等）只计入 failed 并打印警告，
 *   绝不向上抛——补全属于数据质量优化，不能把已经写好的快照标成失败。
 *
 * @param repos 本次参与快照的仓库集合（调用方传入完整候选池，而不是只传 Trending）
 * @param limit 单次补全的仓库数上限，默认 10；超出的留到下一次快照
 * @param options 并发/时间预算/时钟注入，供测试确定性验证预算行为
 */
export async function enrichMissingMetadata(
  repos: RepoRecord[],
  limit = ENRICH_DEFAULT_LIMIT,
  options: EnrichmentOptions = {},
): Promise<EnrichmentResult> {
  // 按 fullName 去重：候选池理论上已按 fullName 合并，但调用方不保证，
  // 重复请求同一条仓库只会浪费上游配额。先完整扫描出全部符合条件的仓库，
  // 才能把「超出单次上限」的部分如实计入 skipped。
  const seen = new Set<string>();
  const eligible: string[] = [];
  for (const repo of repos) {
    if (!needsDetailEnrichment(repo)) continue;
    if (seen.has(repo.fullName)) continue;
    seen.add(repo.fullName);
    eligible.push(repo.fullName);
  }

  const max = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0;
  const candidates = eligible.slice(0, max);
  const result: EnrichmentResult = {
    attempted: 0,
    succeeded: 0,
    failed: 0,
    skipped: eligible.length,
    budgetExhausted: false,
  };
  if (candidates.length === 0) return result;

  const now = options.now ?? Date.now;
  const budgetMs =
    options.timeBudgetMs != null && Number.isFinite(options.timeBudgetMs)
      ? Math.max(0, Math.trunc(options.timeBudgetMs))
      : ENRICH_TIME_BUDGET_MS;
  const concurrency =
    options.concurrency != null && Number.isFinite(options.concurrency)
      ? Math.min(Math.max(Math.trunc(options.concurrency), 1), 10)
      : ENRICH_CONCURRENCY;
  const deadline = now() + budgetMs;

  // 多个 worker 共享 nextIndex 领取候选：JS 单线程下「读取索引 → 自增 → await」
  // 之间没有让出点，因此不会重复领取同一条仓库。
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < candidates.length) {
      // 预算耗尽后不再发起新请求；已发出的请求由 fetchRepoDetailWithBudget 兜住
      if (now() >= deadline) return;
      const fullName = candidates[nextIndex];
      nextIndex += 1;
      result.attempted += 1;
      try {
        const detail = await fetchRepoDetailWithBudget(fullName, deadline - now());
        await upsertRepos([detail.value]);
        result.succeeded += 1;
      } catch (error) {
        // 404 说明上游确实没有这个仓库，其余是限流/网络/超时问题；两者都只记录，
        // 不影响快照结果。日志只打印仓库名与错误，不涉及任何密钥。
        result.failed += 1;
        if (error instanceof RepoNotFoundError) {
          console.warn(`[service] 快照补全：仓库不存在（${fullName}）`);
        } else {
          console.warn(`[service] 快照补全失败（${fullName}）：`, error);
        }
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker()),
  );

  // skipped 为符合条件但未发起请求的总数（上限截断 + 预算耗尽）；budgetExhausted
  // 只在「上限内仍有候选未尝试」时为真，用于区分预算耗尽与正常达到单次上限。
  result.skipped = eligible.length - result.attempted;
  result.budgetExhausted = result.attempted < candidates.length;
  // 存在失败或预算耗尽时输出一行汇总，便于在 Cron 日志里直接看出补全健康度（P2-16）。
  // 失败仓库不做持久负缓存：下一次快照仍会在上限与预算内重试，频率由快照节奏约束。
  if (result.failed > 0 || result.budgetExhausted) {
    console.warn(
      `[service] 快照补全汇总：attempted=${result.attempted} succeeded=${result.succeeded} ` +
        `failed=${result.failed} skipped=${result.skipped} budgetExhausted=${result.budgetExhausted}`,
    );
  }
  return result;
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
/** 内部快照运行结果：额外保留候选池，供在途请求补刷新追踪池后重算名次（不重新抓取上游） */
interface SnapshotRun {
  result: SnapshotResult;
  pool: RepoPool;
}

const snapshotInFlight = new Map<TimeWindow, Promise<SnapshotRun>>();

/**
 * 正在执行的追踪池刷新任务。
 *
 * 单靠 `http_cache` 的「今日已刷新」标记只能在**写完之后**挡住重复抓取：
 * 两个请求同时读到空标记时都会各自去抓 10 页 Search。用一个进程内 Promise
 * 把并发请求收敛成一次抓取，标记仍作为跨进程/重启后的兜底。
 */
let universeRefreshInFlight: Promise<UniverseResult> | null = null;

/**
 * 安全地执行追踪池刷新。
 *
 * `refreshUniverse` 内部已把所有失败降级为 `ok=false`，这里再包一层是防御性的：
 * 追踪池属于「锦上添花」的候选补充，任何意外异常都不能让已经成功的快照请求变成 500。
 * 并发调用复用同一个 Promise，避免同时消耗上游配额。
 */
async function runUniverseRefresh(): Promise<UniverseResult> {
  if (universeRefreshInFlight) return universeRefreshInFlight;

  const run = (async (): Promise<UniverseResult> => {
    try {
      return await refreshUniverse();
    } catch (error) {
      console.warn('[service] 追踪池刷新出现未预期异常，已降级：', error);
      return {
        ok: false,
        requested: 0,
        fetched: 0,
        pages: 0,
        deltaRanks: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  })();

  universeRefreshInFlight = run;
  // 用 then 而非 finally，避免失败时产生未处理的 Promise rejection
  void run.then(
    () => {
      if (universeRefreshInFlight === run) universeRefreshInFlight = null;
    },
    () => {
      if (universeRefreshInFlight === run) universeRefreshInFlight = null;
    },
  );
  return run;
}

/**
 * 抓取当前榜单并写入 repos/snapshots/ranks。
 * 并发调用（同一 window）会复用同一个 Promise（进程内防重入）；
 * 不同 window 之间互不影响；跨进程并发由 SQLite 的主键幂等写入兜底。
 *
 * @param universe 是否刷新每日追踪池。
 *   统一时序：带追踪池的请求先刷新追踪池（写当天 `delta_ranks` 与追踪池元数据/快照），
 *   再构建候选池、计算并写入当日名次，使 `ranks` 与随后实时榜单读到同一版增量榜（P1-1）。
 *   追踪池失败仍只降级为 `universe.ok=false`，不影响快照成功语义。
 */
export async function fetchAndPersistSnapshot(
  window: TimeWindow = DEFAULT_WINDOW,
  universe = false,
): Promise<SnapshotResult> {
  if (!isTimeWindow(window)) {
    throw new InvalidQueryError(`非法 window "${window}"，合法值：${TIME_WINDOWS.join(', ')}`);
  }
  const existing = snapshotInFlight.get(window);
  if (existing) {
    const completed = await existing;
    // 复用了正在执行的任务：若它已带追踪池结果就直接返回；
    // 否则等它成功后再补刷新追踪池，并用同一候选池重算当日名次以保持实时口径一致。
    if (!universe || completed.result.universe) return completed.result;
    const universeResult = await runUniverseRefresh();
    return rerankSnapshotAfterUniverse(window, completed, universeResult);
  }

  const run = runSnapshot(window, universe);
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
  return (await run).result;
}

/**
 * 在途快照完成后补刷新追踪池，再用原候选池重算并覆盖当日 ranks。
 *
 * 刷新会改写当天 `delta_ranks`：若直接返回旧 ranks，实时榜单（读新增量榜）与
 * 刚写入的 ranks（读旧增量榜）会再次分叉。这里不重新抓取 Trending/Search——
 * 先从原候选池剔除上一轮由追踪池并入的条目，再按刷新后的最新增量榜重新合并
 * （只读库），重跑 `recordSnapshots` 覆盖当日名次（`snapshots` 按主键幂等覆盖）。
 */
async function rerankSnapshotAfterUniverse(
  window: TimeWindow,
  run: SnapshotRun,
  universeResult: UniverseResult,
): Promise<SnapshotResult> {
  const { pool, result } = run;
  // 还原上游候选池：追踪池条目只来自 mergeUniversePool，剔除后重新合并不会残留旧集合
  const baseRepos = pool.repos.filter((repo) => !pool.universeFullNames.has(repo.fullName));
  const repoMap = new Map(baseRepos.map((repo) => [repo.fullName, repo]));
  const merge = await mergeUniversePool(window, repoMap);
  const refreshedPool: RepoPool = {
    ...pool,
    repos: [...repoMap.values()],
    precomputed: merge.precomputed,
    universeFullNames: merge.universeFullNames,
    universeCount: merge.precomputed.size,
  };
  const { ranked } = await rankPoolRepos(refreshedPool, window, {
    includeCurrentSnapshot: true,
    currentDate: result.date,
  });
  const sorted = sortRanked(ranked, window).slice(0, MAX_SNAPSHOT_REPOS);
  // 追踪池刷新已经 upsert 了新条目的完整元数据，这里只需覆盖当日快照与名次
  await recordSnapshots(
    result.date,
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
    ...result,
    repos: refreshedPool.repos.length,
    snapshots: sorted.length,
    universe: universeResult,
  };
}

/** 执行一次快照写入（不含锁逻辑） */
async function runSnapshot(window: TimeWindow, universe: boolean): Promise<SnapshotRun> {
  // P1-1 时序统一：universe=1 时必须在构建候选池与计算名次之前刷新追踪池。
  // 刷新会覆盖当天 delta_ranks 并补写追踪池 repos/snapshots；若先写 ranks，
  // 名次基于旧增量榜，而随后实时榜单读取新增量榜，同一份数据下顺序必然分叉。
  const universeResult = universe ? await runUniverseRefresh() : null;

  const pool = await loadRepoPool(window, {});

  // 两条上游同时失败时没有任何可信数据：继续往下跑只会以「0 条仓库」的假成功收场，
  // 且会让前端把当天标记为已快照、不再重试。必须显式失败，交给调用方处理（P1-4）。
  if (!pool.trendingOk && !pool.searchOk) {
    throw new SnapshotUnavailableError(window, { trending: pool.trendingOk, search: pool.searchOk });
  }

  // 固定本次快照日期：增量计算中的「今天当前点」与写库使用同一个 UTC 日期，避免跨日界错位
  const date = todayUtc();

  // 写 ranks 时把「当前值」作为当天快照点补入历史，使写前计算等价于写入后实时
  // getDashboardData 会看到的历史（P1-1）；本次写入不会成为未来日期的基准。
  const { ranked } = await rankPoolRepos(pool, window, {
    includeCurrentSnapshot: true,
    currentDate: date,
  });

  const sorted = sortRanked(ranked, window).slice(0, MAX_SNAPSHOT_REPOS);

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

  // 顺序不能变：先落库快照数值，再补全元数据。
  // 补全只改 repos 表的元数据，不影响当天已写入的 star/fork/issue 与名次；
  // 若放在写快照之前，慢请求会把写入时点拖过 UTC 日界，导致 date 落到错误的一天。
  // 补全内部已兜住所有异常，不会改变本次快照的成功语义。
  const enriched = await enrichMissingMetadata(pool.repos);

  return {
    result: {
      window,
      date,
      repos: pool.repos.length,
      snapshots: sorted.length,
      sources: { trending: pool.trendingOk, search: pool.searchOk },
      enriched,
      universe: universeResult,
    },
    pool,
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

/** 快照写入鉴权结果；reason 供日志与测试区分放行/拒绝的具体原因 */
export type SnapshotAuthReason =
  | 'ok'
  /** 未配置令牌但按本地开发例外/显式开关放行 */
  | 'missing-config'
  /** 未配置令牌且处于生产 + 非本地 Host，已失败关闭 */
  | 'missing-config-production'
  | 'missing-token'
  | 'invalid-token';

/** isSnapshotAuthorized 的可注入上下文；缺省读取 process.env 与 headers.host */
export interface SnapshotAuthContext {
  env?: Record<string, string | undefined>;
  host?: string | null;
}

/**
 * 解析 Host 头并校验端口是否合法；任何畸形输入返回 null。
 *
 * 旧实现只做 `split(':')[0]` / `slice` 剥离端口，导致 `localhost:evil`、
 * `[::1]evil` 等畸形 Host 被误判为本地（P1 遗留观察）。这里改为严格解析：
 * - 拒绝空白/路径/查询/片段/用户信息/反斜杠等字符；
 * - IPv6 仅接受 `[<hex/colon>]` 后接可选纯数字端口；
 * - 普通主机名逐 label 校验（无空 label、无首尾连字符、label ≤ 63）；
 * - 端口必须是 1–65535 的纯数字，不允许空端口或尾部垃圾。
 */
function parseHostHeader(raw: string): { hostname: string; ipv6: boolean } | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || /[\s/?#@\\]/.test(trimmed)) return null;

  // 先尝试 IPv6 字面量：[::1] 或 [::1]:3000
  if (trimmed.includes('[') || trimmed.includes(']')) {
    const match = /^\[([0-9a-f:.]+)\](?::(\d+))?$/.exec(trimmed);
    if (!match) return null;
    const port = match[2];
    if (port !== undefined) {
      const portNumber = Number(port);
      if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) return null;
    }
    return { hostname: match[1], ipv6: true };
  }

  const match = /^([a-z0-9.-]+)(?::(\d+))?$/.exec(trimmed);
  if (!match) return null;
  const hostname = match[1];
  const port = match[2];
  if (port !== undefined) {
    const portNumber = Number(port);
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) return null;
  }
  // 逐 label 校验：同时拒绝空 label（前导/尾随/连续点）与过长的 label
  const labels = hostname.split('.');
  if (
    labels.some(
      (label) => label.length === 0 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
    )
  ) {
    return null;
  }
  return { hostname, ipv6: false };
}

/**
 * 判断请求 Host 是否是本地开发地址。
 *
 * 只有在生产运行时里才需要区分本地/非本地：本地 `localhost:3000` 或 `127.0.0.1`
 * 仍允许无令牌快照；缺失或畸形 Host 保守视为非本地，从而失败关闭。
 * `*.localhost` 覆盖 Next 16 dev server 允许的本地子域写法。
 */
function isLocalRequestHost(host: string | null | undefined): boolean {
  if (!host) return false;
  const parsed = parseHostHeader(host);
  if (!parsed) return false;
  if (parsed.ipv6) return parsed.hostname === '::1';
  return (
    parsed.hostname === 'localhost' ||
    parsed.hostname.endsWith('.localhost') ||
    parsed.hostname === '127.0.0.1'
  );
}

/**
 * 供健康检查使用的配置告警列表。
 *
 * 只暴露「是否配置」的布尔状态与修复提示，绝不读取或输出令牌值本身，
 * 因为 `/api/health` 是公开端点，可被任意探针访问。
 */
export function getSecurityWarnings(
  env: Record<string, string | undefined> = process.env,
): Array<{ code: string; message: string }> {
  const warnings: Array<{ code: string; message: string }> = [];
  if (!env.SNAPSHOT_TOKEN) {
    warnings.push({
      code: 'SNAPSHOT_TOKEN_MISSING',
      message:
        '未配置 SNAPSHOT_TOKEN：本地开发会放行快照写入，生产环境将返回 503 拒绝未鉴权请求',
    });
  }
  return warnings;
}

/**
 * 常量时间字符串比较。
 *
 * 为什么要自己写：快照令牌是长期共享密钥，普通 `===` 会在首个不同字符处提前返回，
 * 攻击者理论上可以通过响应时间逐字符试探。这里始终遍历到两个字符串的较大长度，
 * 用 XOR 累积差异，任何位置不等都会污染最终结果。
 *
 * 长度差异通过 `a.length ^ b.length` 一并计入；长度本身会泄漏，但这是常量时间比较
 * 无法隐藏的信息，也不足以还原令牌内容。
 */
function constantTimeEqual(a: string, b: string): boolean {
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < length; i += 1) {
    // charCodeAt 越界返回 NaN，`|| 0` 将其归零，保证短串缺失位参与比较
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/**
 * 校验快照写入请求携带的共享令牌。
 *
 * 支持两种头，且**先看 Authorization**：
 * - `Authorization: Bearer <token>`（worker/cron 等标准客户端）
 * - `x-snapshot-token: <token>`（便于手工 curl，不污染 Authorization 语义）
 *
 * 未配置 `SNAPSHOT_TOKEN` 时的边界（P1-5 / P2 收口）：
 * - 存在显式 `ALLOW_INSECURE_SNAPSHOT=1` → 放行（受控环境的逃生开关）；
 * - 运行时为生产（共享 `isProductionRuntime`：`NEXTJS_ENV === 'production'` 或
 *   `NODE_ENV === 'production'`，两者都未设置/空串/未知值也按生产处理）且请求
 *   Host 非本地 → 失败关闭，返回 `missing-config-production`（route 映射 503），
 *   避免漏配 secret 时把写库入口暴露给公网；
 * - 其余情况（显式非生产运行时 / 生产但本地 Host）→ 放行并返回 `missing-config`，
 *   由 route 层打印一次警告。
 *
 * 安全约定：返回值只包含 reason，绝不回显令牌；调用方打印日志时也只能用 reason。
 *
 * @param headers 请求头；Bearer 前缀大小写不敏感，令牌本身大小写敏感
 * @param context 可选注入环境与 Host（缺省读取 process.env 与 headers.host），便于单测
 */
export function isSnapshotAuthorized(
  headers: Headers,
  context: SnapshotAuthContext = {},
): {
  ok: boolean;
  reason: SnapshotAuthReason;
} {
  const env = context.env ?? process.env;
  const expected = env.SNAPSHOT_TOKEN;
  if (!expected) {
    if (env.ALLOW_INSECURE_SNAPSHOT === '1') {
      return { ok: true, reason: 'missing-config' };
    }
    const host = context.host !== undefined ? context.host : headers.get('host');
    if (isProductionRuntime(env) && !isLocalRequestHost(host)) {
      return { ok: false, reason: 'missing-config-production' };
    }
    return { ok: true, reason: 'missing-config' };
  }

  const authorization = headers.get('authorization');
  const headerToken =
    authorization && /^bearer\s+/i.test(authorization)
      ? authorization.replace(/^bearer\s+/i, '').trim()
      : headers.get('x-snapshot-token')?.trim();

  if (!headerToken) {
    return { ok: false, reason: 'missing-token' };
  }
  if (!constantTimeEqual(headerToken, expected)) {
    return { ok: false, reason: 'invalid-token' };
  }
  return { ok: true, reason: 'ok' };
}
