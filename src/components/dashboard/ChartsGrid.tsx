'use client';

import dynamic from 'next/dynamic';
import type { ComponentType, ReactNode } from 'react';
import type { DashboardData, RankedRepo } from '@/lib/types';
import { formatInt } from '@/lib/utils';
import { formatDelta } from '@/components/charts/transforms';
import type { SnapshotPoint } from '@/lib/types';

/**
 * 图表组件改为 `next/dynamic` 懒加载，并禁用 SSR。
 *
 * 为什么必须这样做：ECharts + zrender 在 dev 模式下未压缩体积合计约 3.4MB
 * （实测：`echarts/core`+`charts`+`components`+`coord`+`data`+`model`+`scale`
 * +`util` 加 `zrender`，占首屏全部 JS 的近一半）。这些模块原本在
 * `Chart.tsx` 顶层被静态 import，而 `Chart.tsx` 又被本文件静态 import，
 * 结果是：只要 `DashboardView` 这一个客户端组件要挂载，浏览器就必须先
 * 下载 / 编译 / 执行完整个 echarts 技术栈——KPI 卡片和榜单表格本身跟图表
 * 无关，却被迫陪绑等待，哪怕接口数据早就到了。这正是「界面一直在加载、
 * 迟迟看不到任何数据」的真实根因之一：拖慢体感的不是接口，是这块本不该
 * 挡在首屏关键路径上的巨型 JS。
 *
 * 拆成独立 chunk（`ssr:false` 让它只在浏览器端按需请求）之后，KPI/表格
 * 可以在数据一到就立即渲染，图表区域各自异步补上，互不阻塞；加载占位用
 * 与骨架屏一致的 `.skeleton` 样式，避免图表到位前出现布局跳动。
 */
function chartLoading(height: number): () => ReactNode {
  return () => <div className="skeleton w-full rounded-lg" style={{ height }} />;
}

const MetricBarChart = dynamic(
  () => import('@/components/charts/MetricBarChart').then((m) => m.MetricBarChart),
  { ssr: false, loading: chartLoading(480) },
) as ComponentType<import('@/components/charts/MetricBarChart').MetricBarChartProps>;

const LanguageDonutChart = dynamic(
  () => import('@/components/charts/LanguageDonutChart').then((m) => m.LanguageDonutChart),
  { ssr: false, loading: chartLoading(480) },
) as ComponentType<import('@/components/charts/LanguageDonutChart').LanguageDonutChartProps>;

const StarHistogramChart = dynamic(
  () => import('@/components/charts/StarHistogramChart').then((m) => m.StarHistogramChart),
  { ssr: false, loading: chartLoading(420) },
) as ComponentType<import('@/components/charts/StarHistogramChart').StarHistogramChartProps>;

const AgeScatterChart = dynamic(
  () => import('@/components/charts/AgeScatterChart').then((m) => m.AgeScatterChart),
  { ssr: false, loading: chartLoading(420) },
) as ComponentType<import('@/components/charts/AgeScatterChart').AgeScatterChartProps>;

const TrendAreaChart = dynamic(
  () => import('@/components/charts/TrendAreaChart').then((m) => m.TrendAreaChart),
  { ssr: false, loading: chartLoading(360) },
) as ComponentType<import('@/components/charts/TrendAreaChart').TrendAreaChartProps>;

const CompareRadarChart = dynamic(
  () => import('@/components/charts/CompareRadarChart').then((m) => m.CompareRadarChart),
  { ssr: false, loading: chartLoading(360) },
) as ComponentType<import('@/components/charts/CompareRadarChart').CompareRadarChartProps>;

/** 单个图表卡片的外壳：标题 + 可选说明 + 图表本体 */
function ChartCard({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="glass-card rounded-xl p-5">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h3 className="text-base font-semibold text-ink">{title}</h3>
        {hint ? <span className="text-xs text-faint">{hint}</span> : null}
      </div>
      {children}
    </div>
  );
}

/**
 * 图表下方的「快捷仓库列表」。
 *
 * 为什么需要它：ECharts 图表组件本身不暴露点击回调（已确认 MetricBarChart /
 * LanguageDonutChart 等均无 onClick/onSelect），且本任务禁止修改图表组件；
 * 为满足「图表卡片点击某仓库可打开详情抽屉」的交互要求，这里在图表下方
 * 附加一份可点击的 Top N 仓库快捷入口，复用同一份数据，不侵入图表内部。
 */
function QuickRepoList({
  repos,
  onOpenDetail,
}: {
  repos: RankedRepo[];
  onOpenDetail: (fullName: string) => void;
}) {
  if (repos.length === 0) return null;
  return (
    <div className="thin-scrollbar mt-3 flex max-h-24 flex-wrap gap-1.5 overflow-y-auto border-t border-line/60 pt-3">
      {repos.map((repo) => (
        <button
          key={repo.fullName}
          type="button"
          onClick={() => onOpenDetail(repo.fullName)}
          title={`查看 ${repo.fullName} 详情`}
          className="focus-ring rounded-full border border-line bg-surface/50 px-3 py-1.5 text-xs text-muted transition hover:border-accent/40 hover:text-accent"
        >
          {repo.fullName}
        </button>
      ))}
    </div>
  );
}

/** 图表网格 props */
export interface ChartsGridProps {
  data: DashboardData;
  /** 选中仓库的历史趋势（为空代表尚未选择，趋势图显示引导文案） */
  trendPoints: SnapshotPoint[];
  trendRepoName: string | null;
  onOpenDetail: (fullName: string) => void;
  /**
   * 是否处于历史快照视图。
   * 历史快照没有窗口增量，若条形图仍用 delta 口径会整块空白，
   * 与表格里有数据的事实矛盾；因此历史视图强制改用 Star 总数口径。
   */
  historical?: boolean;
}

/**
 * 图表网格：桌面固定两列、移动单列。
 *
 * 为什么不再用三列：1440px 容器下三列时每张卡片仅约 440px 宽，
 * 坐标轴刻度、图例与中文标签会被压到 10–11px，实际阅读很吃力、观感嘈杂。
 * 两列后每张卡片约 700px，图表可以给到 400px 高度，轴标签与图例都能用
 * 12–13px，信息密度下降但可读性明显提升——仪表盘是「看」而不是「塞」。
 */
export function ChartsGrid({
  data,
  trendPoints,
  trendRepoName,
  onOpenDetail,
  historical = false,
}: ChartsGridProps) {
  // 新星仓库维度的排名字段是总 star，且这批仓库大多没有增量记录；
  // 若仍画增量，就会出现「表格 20 行、图上却说暂无数据」的矛盾（用户反馈过）。
  // 历史快照同理：delta 全为 null，只能退回 Star 总数口径。
  const barMetric: 'stars' | 'delta' =
    historical || data.dimension === 'new-repos' ? 'stars' : 'delta';
  const topDelta = data.items.slice(0, 20);
  const topForTrend = data.items.slice(0, 6);

  return (
    <div className="space-y-3">
      {/* 历史视图的图表口径说明：用户看到「没有增量」时需要知道这是数据边界而不是故障 */}
      {historical ? (
        <p className="glass-card rounded-xl px-5 py-3 text-[13px] leading-relaxed text-muted">
          历史快照不含增量数据，条形图按 Star 总数展示；趋势与分布类图表仍基于当日快照。
        </p>
      ) : null}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <ChartCard
          title={barMetric === 'stars' ? 'Star 总数 Top 20' : 'Star 增量 Top 20'}
          hint={
            historical
              ? '历史快照'
              : barMetric === 'stars'
                ? '新星仓库内按 Star'
                : data.window === 'all'
                  ? '累计'
                  : '窗口内'
          }
        >
          <MetricBarChart repos={topDelta} metric={barMetric} limit={20} height={480} />
          <QuickRepoList repos={topDelta.slice(0, 8)} onOpenDetail={onOpenDetail} />
        </ChartCard>

        <ChartCard title="语言分布">
          <LanguageDonutChart stats={data.languages} height={480} />
        </ChartCard>

        <ChartCard title="Star 区间分布">
          <StarHistogramChart repos={data.items} height={420} />
        </ChartCard>

        <ChartCard title="仓库年龄 vs Star">
          <AgeScatterChart repos={data.items} height={420} />
        </ChartCard>

        <ChartCard title="历史趋势" hint={trendRepoName ?? undefined}>
          <TrendAreaChart points={trendPoints} height={360} />
          {/* 快捷列表始终展示：点击可跳转到该仓库详情查看其完整历史，
              而不是就地替换本卡片的曲线（避免引入额外的联动状态） */}
          <QuickRepoList repos={topForTrend} onOpenDetail={onOpenDetail} />
        </ChartCard>

        {/*
          六维对比里「窗口增量」是其中一维：历史快照的 delta 全为 null，
          归一化后该维恒为 0，两个仓库看起来都「没有增长」，属于会误导人的空态。
          与其展示一张失真的图，不如在历史视图下隐藏它，保留其余仍可信的图表。
        */}
        {historical ? null : (
          <ChartCard title="六维对比">
            <CompareRadarChart
              primary={data.items[0] ?? null}
              secondary={data.items[1] ?? null}
              height={360}
            />
            <p className="mt-2 text-xs leading-relaxed text-faint">
              展示当前榜单前两名的综合对比：{formatInt(data.items[0]?.stars ?? 0)} vs{' '}
              {formatInt(data.items[1]?.stars ?? 0)} star · 增量{' '}
              {formatDelta(data.items[0]?.delta ?? 0)} vs {formatDelta(data.items[1]?.delta ?? 0)}
            </p>
          </ChartCard>
        )}
      </div>
    </div>
  );
}
