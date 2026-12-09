import type { LanguageStat, RankedRepo, SnapshotPoint } from '../../lib/types';
import { formatCount, formatInt } from '../../lib/utils';

/**
 * 图表数据转换层。
 *
 * 这一层刻意与 React / ECharts 解耦：所有函数都是纯函数，输入领域模型、输出可直接
 * 喂给 ECharts 的数组或标量。这样做的原因有两点：
 * 1. 分箱、归一化、空值排除这些规则最容易出错，必须能脱离 DOM 用单测覆盖；
 * 2. 页面层将来若要复用同一套口径（例如表格内的 mini 图），不必复制逻辑。
 */

/** 一天对应的毫秒数，年龄计算与「近期活跃度」衰减共用 */
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** 一年按 365.25 天计算，避免闰年让「年龄」在边界上跳变 */
const MS_PER_YEAR = 365.25 * MS_PER_DAY;

/**
 * 把时间字符串解析为毫秒时间戳。
 * 非法值与缺失值统一返回 null，由调用方决定「排除」还是「记 0」。
 */
function parseTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

/**
 * 推算仓库年龄（年）。
 * 缺失或非法 createdAt 返回 null；未来时间视为 0（脏数据不应产生负年龄）。
 */
export function ageInYears(createdAt: string | null | undefined, now: Date = new Date()): number | null {
  const created = parseTime(createdAt);
  if (created === null) return null;
  const years = (now.getTime() - created) / MS_PER_YEAR;
  return Math.max(0, years);
}

/* ------------------------------------------------------------------ */
/* 排行条形图（窗口增量 / Star 总数共用）                                */
/* ------------------------------------------------------------------ */

/**
 * 条形图度量口径。
 *
 * - `delta`：窗口内 Star 增量，用于 Star 增量榜；
 * - `stars`：仓库当前 Star 总数，用于「新星仓库」榜——这一维度的排名字段就是总 star，
 *   而且新仓库大多来自 Search（没有 Trending 增量、快照历史也不足），
 *   若仍按增量取值，整张图会因为没有一条有效增量而变成「暂无数据」。
 */
export type BarMetric = 'delta' | 'stars';

/** 条形图中的一条仓库记录 */
export interface BarEntry {
  fullName: string;
  /** 度量的真实值（增量或 star 总数），保留原始值用于标签与 tooltip */
  metricValue: number;
  /** 用于绘制条长的展示值：非正值会被抬到最小可见长度 */
  value: number;
  /** 度量值为 0 或负数：需要中性色 + 最小可见长度，而不是画成不存在的条 */
  nonPositive: boolean;
}

/** 排行条形图转换结果 */
export interface BarsResult {
  entries: BarEntry[];
  /** 因度量缺失（例如增量为 null）被排除的仓库数量；`stars` 口径下恒为 0 */
  excluded: number;
}

/** 取出某个仓库在当前口径下的度量值；增量缺失返回 null（无法表达） */
function metricValueOf(repo: RankedRepo, metric: BarMetric): number | null {
  if (metric === 'stars') return repo.stars;
  return typeof repo.delta === 'number' && Number.isFinite(repo.delta) ? repo.delta : null;
}

/**
 * 将榜单转换为排行条形图数据（增量榜与新星仓库榜共用）。
 *
 * 排序与截断：按度量值降序取前 limit 个；`delta` 口径下增量为 null 的仓库无法表达，
 * 直接排除并计数，让组件可以提示「已排除 N 个数据不足的仓库」；
 * `stars` 口径下每个仓库都有 star 数，不会排除任何记录。
 *
 * 尺度选择：这里使用**线性**尺度而不是对数。规格要求「条长与度量成正比」，
 * 且同一窗口内的数值单位一致、量级通常在同一数量级内，线性最符合直觉。
 * 对数尺度会把 1 与 10 的视觉差距压得过大，反而误导读者。
 *
 * 非正值处理：0 与负数（增量可能为负）没有可绘制的长度，但完全省略会让人误以为
 * 仓库不在榜单里。因此把展示值抬到「最大值 × 2%」作为最小可见长度，同时用
 * nonPositive 标记，组件据此换中性色，并在标签上显示真实数值（含负号）。
 */
export function buildMetricBars(
  repos: RankedRepo[],
  limit = 20,
  metric: BarMetric = 'delta',
): BarsResult {
  const valid = repos.filter((repo) => metricValueOf(repo, metric) !== null);
  const excluded = repos.length - valid.length;
  const sorted = valid
    .slice()
    .sort(
      (a, b) =>
        (metricValueOf(b, metric) ?? 0) - (metricValueOf(a, metric) ?? 0) ||
        b.stars - a.stars ||
        a.fullName.localeCompare(b.fullName),
    )
    .slice(0, Math.max(0, limit));

  const maxPositive = sorted.reduce((max, repo) => Math.max(max, metricValueOf(repo, metric) ?? 0), 0);
  // 全部为非正值时给一个固定的 1，保证每条都还有可见长度
  const minVisible = maxPositive > 0 ? maxPositive * 0.02 : 1;

  return {
    excluded,
    entries: sorted.map((repo) => {
      const metricValue = metricValueOf(repo, metric) as number;
      return {
        fullName: repo.fullName,
        metricValue,
        value: metricValue > 0 ? metricValue : minVisible,
        nonPositive: metricValue <= 0,
      };
    }),
  };
}

/* ------------------------------------------------------------------ */
/* 语言分布环形图                                                      */
/* ------------------------------------------------------------------ */

/** 环形图中的一个语言扇区 */
export interface LanguageSlice {
  name: string;
  /** 仓库数量，即扇区取值 */
  value: number;
  /** 占比（0-100，保留 1 位小数），用于标签与 tooltip */
  percent: number;
  /** 该语言下仓库的 star 合计 */
  stars: number;
  /** 该语言下仓库的窗口增量合计 */
  delta: number;
}

/** 语言环形图转换结果 */
export interface LanguageSlicesResult {
  slices: LanguageSlice[];
  /** 参与统计的仓库总数 */
  total: number;
  /** 被合并进「其他」的分类数量（不含原有的「其他」） */
  merged: number;
}

/** 语言分类上限：超过该值时把长尾合并进「其他」 */
export const DEFAULT_LANGUAGE_SLICES = 8;
export const OTHER_LANGUAGE_LABEL = '其他';

/**
 * 将语言聚合结果转换为环形图扇区。
 *
 * 规则来自规格：分类数量不超过 8 个（前 7 + 1 个「其他」），且占比之和为 100%。
 * 实现上先把已有的「其他」（通常来自 language 为 null 的仓库）拆出来，
 * 再取数量前 (maxSlices - 1) 的语言，剩余长尾与原有的「其他」合并为一个扇区，
 * 这样既不会出现两个「其他」，也能保证结果数量 ≤ maxSlices。
 */
export function buildLanguageSlices(
  stats: LanguageStat[],
  maxSlices = DEFAULT_LANGUAGE_SLICES,
): LanguageSlicesResult {
  const valid = stats.filter((stat) => Number.isFinite(stat.count) && stat.count > 0);
  const total = valid.reduce((sum, stat) => sum + stat.count, 0);
  if (total === 0) return { slices: [], total: 0, merged: 0 };

  // 先分离出原本的「其他」桶，避免最终出现重复分类
  const existingOther = valid.filter((stat) => stat.language === OTHER_LANGUAGE_LABEL);
  const named = valid.filter((stat) => stat.language !== OTHER_LANGUAGE_LABEL);
  const otherBucket = existingOther.reduce(
    (acc, stat) => ({
      count: acc.count + stat.count,
      stars: acc.stars + stat.stars,
      delta: acc.delta + stat.delta,
      isMerged: true,
    }),
    { count: 0, stars: 0, delta: 0, isMerged: false },
  );

  named.sort((a, b) => b.count - a.count || a.language.localeCompare(b.language));
  const keepCount = Math.max(0, maxSlices - 1);
  const kept = named.slice(0, keepCount);
  const tail = named.slice(keepCount);

  const slices: LanguageSlice[] = kept.map((stat) => ({
    name: stat.language,
    value: stat.count,
    percent: Math.round((stat.count / total) * 1000) / 10,
    stars: stat.stars,
    delta: stat.delta,
  }));

  const mergedCount = tail.reduce((sum, stat) => sum + stat.count, 0);
  const mergedStars = tail.reduce((sum, stat) => sum + stat.stars, 0);
  const mergedDelta = tail.reduce((sum, stat) => sum + stat.delta, 0);
  const otherCount = otherBucket.count + mergedCount;

  if (otherCount > 0) {
    slices.push({
      name: OTHER_LANGUAGE_LABEL,
      value: otherCount,
      percent: Math.round((otherCount / total) * 1000) / 10,
      stars: otherBucket.stars + mergedStars,
      delta: otherBucket.delta + mergedDelta,
    });
  }

  // merged 只统计「被长尾合并」的分类数，原有的「其他」不算合并，
  // 这样组件文案「N 种语言合并为其他」不会虚高。
  return { slices, total, merged: tail.length };
}

/* ------------------------------------------------------------------ */
/* star 对数分箱直方图                                                 */
/* ------------------------------------------------------------------ */

/**
 * star 分箱边界（左闭右开，最后一箱包含上界以上）。
 * 直接采用规格给定的 0/100/500/1k/5k/10k/50k/100k，而不是等宽或纯对数分箱：
 * 这组边界贴合 GitHub 上常见的 star 量级（个人项目、小工具、热门项目、顶级项目），
 * 既能保留 0-100 的小值分箱，也不会让 100k+ 的仓库把其余分箱压成一根柱。
 */
export const STAR_BIN_BOUNDARIES = [0, 100, 500, 1_000, 5_000, 10_000, 50_000, 100_000] as const;

/** 直方图中的一个分箱 */
export interface StarBin {
  label: string;
  /** 下界（含） */
  min: number;
  /** 上界（不含）；null 表示无上限（最后一箱） */
  max: number | null;
  count: number;
  /** 该分箱内最多 sampleLimit 个仓库全名，供 tooltip 展示 */
  samples: string[];
}

/** 分箱边界的展示文案：1000 显示为 1k，避免坐标轴标签过长 */
function formatBinEdge(value: number): string {
  return value >= 1_000 ? `${value / 1_000}k` : String(value);
}

/**
 * 按 star 数把仓库放入对数分箱。
 * 负数与非法值归入第一箱（GitHub 实际不会出现，但数据层可能给脏值）；
 * 正好落在边界上的值归入右侧区间（例如 100 属于「100-500」），与左闭右开一致。
 */
export function buildStarHistogram(repos: RankedRepo[], sampleLimit = 3): StarBin[] {
  const bins: StarBin[] = STAR_BIN_BOUNDARIES.map((min, index) => {
    const max = index + 1 < STAR_BIN_BOUNDARIES.length ? STAR_BIN_BOUNDARIES[index + 1] : null;
    return {
      min,
      max,
      label: max === null ? `${formatBinEdge(min)}+` : `${formatBinEdge(min)}-${formatBinEdge(max)}`,
      count: 0,
      samples: [],
    };
  });

  for (const repo of repos) {
    const stars = Number.isFinite(repo.stars) ? Math.max(0, repo.stars) : 0;
    // 从后往前找第一个满足 stars >= min 的箱子，落在边界上时自然进入右侧箱
    let index = 0;
    for (let i = bins.length - 1; i >= 0; i -= 1) {
      if (stars >= bins[i].min) {
        index = i;
        break;
      }
    }
    bins[index].count += 1;
    if (bins[index].samples.length < sampleLimit) {
      bins[index].samples.push(repo.fullName);
    }
  }

  return bins;
}

/* ------------------------------------------------------------------ */
/* 年龄-热度散点图                                                     */
/* ------------------------------------------------------------------ */

/** 增量档位：仅用于散点配色，不参与排序 */
export type DeltaTier = 'high' | 'medium' | 'low' | 'none';

/** 增量档位阈值（窗口内增量绝对值） */
export const DELTA_TIER_THRESHOLDS = { high: 1_000, medium: 100 } as const;

/** 散点图中的一个仓库点 */
export interface AgeScatterPoint {
  fullName: string;
  /** 仓库年龄（年，保留 2 位小数） */
  ageYears: number;
  stars: number;
  delta: number | null;
  createdAt: string;
  tier: DeltaTier;
}

/** 散点图转换结果 */
export interface AgeScatterResult {
  points: AgeScatterPoint[];
  /** 因缺失/非法 createdAt 被排除的仓库数（规格要求展示该数字） */
  excluded: number;
}

/** 根据窗口增量划分配色档位；null 视为「数据不足」档 */
export function deltaTier(delta: number | null): DeltaTier {
  if (typeof delta !== 'number' || !Number.isFinite(delta)) return 'none';
  if (delta >= DELTA_TIER_THRESHOLDS.high) return 'high';
  if (delta >= DELTA_TIER_THRESHOLDS.medium) return 'medium';
  if (delta > 0) return 'low';
  return 'none';
}

/**
 * 构建年龄-热度散点。
 *
 * 规格明确要求：缺少 createdAt 的仓库必须排除，且要把排除数量告知用户。
 * 这里同时排除非法日期（例如 trending 抓取不完整的空串），二者都属于「无法定位横轴」。
 * star 为 0 的仓库仍保留：对数轴由组件侧做下限兜底，不在这里丢数据。
 */
export function buildAgeScatter(repos: RankedRepo[], now: Date = new Date()): AgeScatterResult {
  const points: AgeScatterPoint[] = [];
  let excluded = 0;

  for (const repo of repos) {
    const age = ageInYears(repo.createdAt, now);
    if (age === null) {
      excluded += 1;
      continue;
    }
    points.push({
      fullName: repo.fullName,
      ageYears: Math.round(age * 100) / 100,
      stars: Number.isFinite(repo.stars) ? Math.max(0, repo.stars) : 0,
      delta: typeof repo.delta === 'number' && Number.isFinite(repo.delta) ? repo.delta : null,
      createdAt: repo.createdAt as string,
      tier: deltaTier(repo.delta),
    });
  }

  return { points, excluded };
}

/* ------------------------------------------------------------------ */
/* 趋势面积图                                                          */
/* ------------------------------------------------------------------ */

/** 趋势面积图的序列数据 */
export interface TrendSeries {
  dates: string[];
  stars: number[];
  forks: number[];
  issues: number[];
  /** 是否满足「至少 2 个点」的绘图条件；false 时组件渲染占位文案 */
  hasEnough: boolean;
}

/**
 * 规范化快照序列：过滤非法日期、按日期升序、同一天只保留最后一条。
 * 同一天重复快照（例如手动补跑脚本）取后者，因为后写入的通常更完整。
 * 历史不足 2 个点时仍然返回数据，由组件决定显示「历史数据积累中」占位。
 */
export function buildTrendSeries(points: SnapshotPoint[]): TrendSeries {
  const byDate = new Map<string, SnapshotPoint>();
  for (const point of points) {
    if (!point?.date || !Number.isFinite(point.stars)) continue;
    const parsed = new Date(`${point.date}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime())) continue;
    byDate.set(point.date, point);
  }

  const ordered = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  return {
    dates: ordered.map((point) => point.date),
    stars: ordered.map((point) => point.stars),
    forks: ordered.map((point) => (Number.isFinite(point.forks) ? point.forks : 0)),
    issues: ordered.map((point) => (Number.isFinite(point.issues) ? point.issues : 0)),
    hasEnough: ordered.length >= 2,
  };
}

/* ------------------------------------------------------------------ */
/* 双仓库对比雷达图                                                    */
/* ------------------------------------------------------------------ */

/**
 * 雷达图的 6 个维度，顺序与规格一致：
 * 窗口增量、总 star、fork 比、近期活跃度、社区规模、新鲜度。
 * 每个维度都给出「原始值 → 0-100 分」的固定归一化基准，原因见下方注释。
 */
export const RADAR_DIMENSIONS = [
  '窗口增量',
  '总 Star',
  'Fork 比',
  '近期活跃度',
  '社区规模',
  '新鲜度',
] as const;

/** 单个仓库的雷达数据：归一化分值 + 原始值 + 用于 tooltip 的原始值文案 */
export interface RadarRepoValues {
  values: number[];
  raw: number[];
  rawText: string[];
}

/** 雷达对比结果；series 最多 2 组，只选一个仓库时只有 1 组 */
export interface RadarComparison {
  dimensions: string[];
  series: Array<RadarRepoValues & { name: string }>;
}

/** 将分数限制在 0-100，并保留 1 位小数 */
function clampScore(score: number): number {
  if (!Number.isFinite(score)) return 0;
  return Math.round(Math.min(100, Math.max(0, score)) * 10) / 10;
}

/**
 * 对数刻度归一化：log10(1 + value) / log10(1 + reference)。
 * star / 增量 / 社区规模都呈长尾分布，直接线性归一化会让头部仓库把其他维度压平；
 * 用 log1p 压缩量级后，100 与 10k 的差距仍然可见，但不会掩盖其他维度。
 */
function logScore(value: number, reference: number): number {
  const safe = Math.max(0, value);
  return clampScore((Math.log10(1 + safe) / Math.log10(1 + reference)) * 100);
}

/** 归一化基准：窗口增量 100k、总 star 1M、社区规模 100k，覆盖 GitHub 顶级仓库量级 */
const RADAR_REFERENCES = {
  delta: 100_000,
  stars: 1_000_000,
  community: 100_000,
} as const;

/**
 * 归一化公式（全部输出 0-100 分，固定基准，便于单仓库也画出有意义的形状）：
 * 1. 窗口增量：log10(1 + max(delta, 0)) / log10(1 + 100000) × 100；
 *    负增量按 0 处理——雷达图无法表达负值，增量图的负值语义由条形图承担。
 * 2. 总 star：log10(1 + stars) / log10(1 + 1000000) × 100。
 * 3. fork 比：min(forks / stars, 0.5) / 0.5 × 100；star 为 0 时记 0。
 *    封顶 0.5 是因为 fork/star 超过 50% 已属异常高，继续线性放大会挤压其他维度。
 * 4. 近期活跃度：exp(-距最近推送天数 / 60) × 100；30 天前约 61 分、60 天前约 37 分。
 *    指数衰减比「有/无」二元判断更能体现活跃度差异；缺失 pushedAt 记 0。
 * 5. 社区规模：log10(1 + forks + issues) / log10(1 + 100000) × 100。
 *    issues 计入社区规模是因为 issue 数量反映外部参与度。
 * 6. 新鲜度：exp(-仓库年龄年数 / 3) × 100；新建仓库接近 100，10 年仓库约 3.6 分。
 *    缺失 createdAt 记 0，与散点图「缺创建时间无法评估」的口径一致。
 *
 * 之所以不采用「两个仓库同维度取最大值归一」的成对归一化：
 * 那样单个仓库会被画成满分多边形，且换一个对比对象形状就完全变化，
 * 用户无法在不同对比之间做纵向比较。
 */
export function normalizeRadarRepo(repo: RankedRepo, now: Date = new Date()): RadarRepoValues {
  const stars = Number.isFinite(repo.stars) ? Math.max(0, repo.stars) : 0;
  const forks = Number.isFinite(repo.forks) ? Math.max(0, repo.forks) : 0;
  const issues = Number.isFinite(repo.issues) ? Math.max(0, repo.issues) : 0;
  const delta = typeof repo.delta === 'number' && Number.isFinite(repo.delta) ? repo.delta : null;

  const pushed = parseTime(repo.pushedAt);
  const pushedDays = pushed === null ? null : Math.max(0, (now.getTime() - pushed) / MS_PER_DAY);
  const age = ageInYears(repo.createdAt, now);

  const forkRatio = stars > 0 ? forks / stars : 0;
  const community = forks + issues;

  const raw = [delta ?? 0, stars, forkRatio, pushedDays ?? 0, community, age ?? 0];
  const rawText = [
    delta === null ? '数据不足' : `${delta >= 0 ? '+' : ''}${formatInt(delta)}`,
    formatInt(stars),
    stars > 0 ? `${(forkRatio * 100).toFixed(1)}%` : '—',
    pushedDays === null ? '无推送记录' : `${Math.round(pushedDays)} 天前`,
    formatInt(community),
    age === null ? '未知' : `${age.toFixed(1)} 年`,
  ];

  const values = [
    logScore(Math.max(0, delta ?? 0), RADAR_REFERENCES.delta),
    logScore(stars, RADAR_REFERENCES.stars),
    clampScore((Math.min(forkRatio, 0.5) / 0.5) * 100),
    pushedDays === null ? 0 : clampScore(Math.exp(-pushedDays / 60) * 100),
    logScore(community, RADAR_REFERENCES.community),
    age === null ? 0 : clampScore(Math.exp(-age / 3) * 100),
  ];

  return { values, raw, rawText };
}

/**
 * 构建雷达对比数据。
 * 传入数组而不是两个具名参数，组件侧只需处理「为空 / 1 个 / 2 个」三种情况；
 * 超过 2 个时截断，避免误用导致图例失控。
 */
export function buildRadarComparison(
  repos: Array<RankedRepo | null | undefined>,
  now: Date = new Date(),
): RadarComparison {
  const series = repos
    .filter((repo): repo is RankedRepo => Boolean(repo))
    .slice(0, 2)
    .map((repo) => ({ name: repo.fullName, ...normalizeRadarRepo(repo, now) }));

  return { dimensions: [...RADAR_DIMENSIONS], series };
}

/* ------------------------------------------------------------------ */
/* 通用格式化                                                          */
/* ------------------------------------------------------------------ */

/** 增量带符号格式化：+1.2k / -34 / 0，供条形图标签与 tooltip 复用 */
export function formatDelta(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const prefix = value > 0 ? '+' : '';
  return `${prefix}${formatCount(value)}`;
}
