import type {
  DeltaSource,
  LanguageStat,
  OwnerStat,
  RankedRepo,
  RepoRecord,
  SnapshotPoint,
  TimeWindow,
  TopicStat,
} from '../types';
import { WINDOWS, daysAgo } from '../utils';

/** 增量计算结果 */
export interface DeltaResult {
  delta: number | null;
  source: DeltaSource;
}

/**
 * 计算仓库在指定窗口内的 star 增量。
 * 优先级：快照历史覆盖窗口 → 快照差值；否则使用 Trending 官方增量；都没有则标记不足。
 * 「覆盖窗口」要求最早快照至少早于 (窗口天数 - 1) 天，避免用 1 天的差值冒充 7 天。
 */
export function computeDelta(
  currentStars: number,
  history: SnapshotPoint[],
  window: TimeWindow,
  trendingDelta?: number | null,
): DeltaResult {
  if (window === 'all') return { delta: null, source: 'insufficient' };

  const neededDays = WINDOWS[window].days;
  const threshold = daysAgo(Math.max(neededDays - 1, 0));
  const earliest = history[0];

  if (history.length >= 2 && earliest && earliest.date <= threshold) {
    return { delta: currentStars - earliest.stars, source: 'snapshot' };
  }

  if (typeof trendingDelta === 'number' && Number.isFinite(trendingDelta)) {
    return { delta: trendingDelta, source: 'trending' };
  }

  return { delta: null, source: 'insufficient' };
}

/**
 * 榜单稳定排序：
 * - all 窗口按当前 star 降序；
 * - 其余窗口按增量降序，增量缺失排最后，再按当前 star 降序、全名升序兜底。
 */
export function sortRanked(items: RankedRepo[], window: TimeWindow): RankedRepo[] {
  return [...items].sort((a, b) => {
    if (window === 'all') {
      if (b.stars !== a.stars) return b.stars - a.stars;
      return a.fullName.localeCompare(b.fullName);
    }
    const da = a.delta ?? Number.NEGATIVE_INFINITY;
    const db = b.delta ?? Number.NEGATIVE_INFINITY;
    if (da !== db) return db - da;
    if (b.stars !== a.stars) return b.stars - a.stars;
    return a.fullName.localeCompare(b.fullName);
  });
}

/** 按语言聚合；没有主语言的仓库归入「其他」 */
export function aggregateLanguages(repos: RankedRepo[]): LanguageStat[] {
  const map = new Map<string, LanguageStat>();
  for (const repo of repos) {
    const key = repo.language ?? '其他';
    const stat = map.get(key) ?? { language: key, count: 0, delta: 0, stars: 0 };
    stat.count += 1;
    stat.delta += repo.delta ?? 0;
    stat.stars += repo.stars;
    map.set(key, stat);
  }
  return [...map.values()].sort((a, b) => b.delta - a.delta || b.count - a.count);
}

/** 按 owner 聚合 */
export function aggregateOwners(repos: RankedRepo[]): OwnerStat[] {
  const map = new Map<string, OwnerStat>();
  for (const repo of repos) {
    const stat = map.get(repo.owner) ?? { owner: repo.owner, count: 0, delta: 0, stars: 0 };
    stat.count += 1;
    stat.delta += repo.delta ?? 0;
    stat.stars += repo.stars;
    map.set(repo.owner, stat);
  }
  return [...map.values()].sort((a, b) => b.delta - a.delta || b.stars - a.stars);
}

/** 按 topic 聚合；一个仓库的多个 topic 分别计数 */
export function aggregateTopics(repos: RankedRepo[]): TopicStat[] {
  const map = new Map<string, TopicStat>();
  for (const repo of repos) {
    for (const topic of repo.topics) {
      const stat = map.get(topic) ?? { topic, count: 0, delta: 0 };
      stat.count += 1;
      stat.delta += repo.delta ?? 0;
      map.set(topic, stat);
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count || b.delta - a.delta).slice(0, 24);
}

/** 判断仓库是否满足筛选条件（语言 / topic / 关键词，AND 关系） */
export function matchesFilters(
  repo: RepoRecord,
  filters: { language?: string; topic?: string; keyword?: string },
): boolean {
  if (filters.language && (repo.language ?? '').toLowerCase() !== filters.language.toLowerCase()) {
    return false;
  }
  if (filters.topic && !repo.topics.some((t) => t.toLowerCase() === filters.topic!.toLowerCase())) {
    return false;
  }
  if (filters.keyword) {
    const kw = filters.keyword.toLowerCase();
    const haystack = `${repo.fullName} ${repo.description ?? ''}`.toLowerCase();
    if (!haystack.includes(kw)) return false;
  }
  return true;
}
