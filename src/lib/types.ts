/**
 * 仪表盘核心数据模型。
 * 这里只定义跨层共享的结构，采集层、计算层与视图层都依赖这些类型。
 */

/** 支持的时间窗口；all 表示不做窗口限制（总 star 口径） */
export type TimeWindow = 'daily' | 'weekly' | 'monthly' | 'all';

/** 榜单维度 */
export type RankingDimension = 'star-delta' | 'new-repos' | 'language' | 'topic' | 'owner';

/** 增量数据来源：快照差值 / Trending 官方增量 / 数据不足 */
export type DeltaSource = 'snapshot' | 'trending' | 'insufficient';

/** 归一化后的仓库记录 */
export interface RepoRecord {
  fullName: string;
  owner: string;
  name: string;
  description: string | null;
  language: string | null;
  stars: number;
  forks: number;
  issues: number;
  createdAt: string | null;
  pushedAt: string | null;
  license: string | null;
  topics: string[];
  url: string;
  avatarUrl: string;
}

/** Trending 解析结果：仓库 + 该窗口内的官方增量 + 榜内名次 */
export interface TrendingEntry {
  repo: RepoRecord;
  /**
   * 页面上的官方增量；解析失败时为 null。
   * 不能用 0 代替：0 是合法增量，会让 computeDelta 误判为「已有数据」并参与排序。
   */
  delta: number | null;
  rank: number;
}

/** 榜单中的仓库：在基础记录上补充增量语义 */
export interface RankedRepo extends RepoRecord {
  delta: number | null;
  deltaSource: DeltaSource;
  /** Trending 榜内名次，仅当窗口与目标窗口一致时有值 */
  trendRank: number | null;
  /**
   * 相对上一周期的名次变化，正数表示上升。
   * null 的语义由响应的 `rankDeltaAvailable` 决定：
   * - 适用（true）时表示上一周期不在榜（新上榜）；
   * - 不适用（false，如筛选/历史/非增量维度）时不得解读为「新上榜」。
   */
  rankDelta: number | null;
}

/** 语言聚合统计 */
export interface LanguageStat {
  language: string;
  count: number;
  delta: number;
  stars: number;
}

/** Owner（组织或个人）聚合统计 */
export interface OwnerStat {
  owner: string;
  count: number;
  delta: number;
  stars: number;
}

/** Topic 聚合统计 */
export interface TopicStat {
  topic: string;
  count: number;
  delta: number;
}

/** 仪表盘一次查询返回的完整数据集 */
export interface DashboardData {
  window: TimeWindow;
  dimension: RankingDimension;
  items: RankedRepo[];
  newRepos: RankedRepo[];
  languages: LanguageStat[];
  topics: TopicStat[];
  owners: OwnerStat[];
  totals: {
    repos: number;
    delta: number;
    stars: number;
    newRepos: number;
    languages: number;
  };
  updatedAt: string;
  stale: boolean;
  /**
   * 两条上游是否同时不可用。
   * stale 只表示「正在展示过期缓存」，无法表达「完全没有数据」；
   * 前端需要在 degraded=true 时展示错误与重试入口，而不是伪装成实时空数据。
   */
  degraded: boolean;
  /** 快照已覆盖的天数，用于提示历史数据是否充足 */
  coverageDays: number;
  /** 是否为历史快照视图 */
  historical: boolean;
  /** 历史快照对应的 UTC 日期；实时查询为 null */
  snapshotDate: string | null;
  /**
   * 名次变化是否适用于本次响应。
   * 仅实时、非 all 窗口、star-delta 维度、无任何筛选且读取了历史名次时为 true；
   * 为 false 时所有条目 rankDelta 恒为 null 且语义是「不适用」而非「新上榜」，
   * 前端必须据此隐藏名次变化列。
   */
  rankDeltaAvailable: boolean;
  /**
   * 本次榜单是否包含「每日追踪池」条目。
   * 追踪池增量来自数据库预计算，与 Trending/Search 的实时口径不同；
   * 前端据此提示用户部分数据来自快照追踪池，而不是实时抓取。
   */
  universeTracked: boolean;
  sources: {
    trending: boolean;
    search: boolean;
    snapshots: number;
  };
}

/** 单仓库历史快照 */
export interface SnapshotPoint {
  date: string;
  stars: number;
  forks: number;
  issues: number;
}

/** 上游请求结果包装：统一携带缓存与时效信息 */
export interface CachedResult<T> {
  value: T;
  stale: boolean;
  fetchedAt: string;
}
