'use client';

import type { ReactNode } from 'react';
import type { DashboardData, RankedRepo } from '@/lib/types';
import { formatInt } from '@/lib/utils';
import { formatDelta } from '@/components/charts/transforms';
import { DeltaBarChart } from '@/components/charts/DeltaBarChart';
import { LanguageDonutChart } from '@/components/charts/LanguageDonutChart';
import { StarHistogramChart } from '@/components/charts/StarHistogramChart';
import { AgeScatterChart } from '@/components/charts/AgeScatterChart';
import { TrendAreaChart } from '@/components/charts/TrendAreaChart';
import { CompareRadarChart } from '@/components/charts/CompareRadarChart';
import type { SnapshotPoint } from '@/lib/types';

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
    <div className="glass-card rounded-xl p-4">
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-ink">{title}</h3>
        {hint ? <span className="text-[11px] text-faint">{hint}</span> : null}
      </div>
      {children}
    </div>
  );
}

/**
 * 图表下方的「快捷仓库列表」。
 *
 * 为什么需要它：ECharts 图表组件本身不暴露点击回调（已确认 DeltaBarChart /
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
          className="focus-ring rounded-full border border-line bg-surface/50 px-2.5 py-1 text-[11px] text-muted transition hover:border-accent/40 hover:text-accent"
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
}

/**
 * 图表网格：桌面 2–3 列，移动单列（由外层容器的 grid 类控制）。
 * 每张图表下方附带可点击的快捷仓库列表，用于打开详情抽屉。
 */
export function ChartsGrid({ data, trendPoints, trendRepoName, onOpenDetail }: ChartsGridProps) {
  const topDelta = data.items.slice(0, 20);
  const topForTrend = data.items.slice(0, 6);

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
      <ChartCard title="Star 增量 Top 20" hint={data.window === 'all' ? '累计' : '窗口内'}>
        <DeltaBarChart repos={topDelta} limit={20} height={360} />
        <QuickRepoList repos={topDelta.slice(0, 8)} onOpenDetail={onOpenDetail} />
      </ChartCard>

      <ChartCard title="语言分布">
        <LanguageDonutChart stats={data.languages} height={360} />
      </ChartCard>

      <ChartCard title="Star 区间分布">
        <StarHistogramChart repos={data.items} height={360} />
      </ChartCard>

      <ChartCard title="仓库年龄 vs Star">
        <AgeScatterChart repos={data.items} height={380} />
      </ChartCard>

      <ChartCard
        title="历史趋势"
        hint={trendRepoName ?? undefined}
      >
        <TrendAreaChart points={trendPoints} height={320} />
        {/* 快捷列表始终展示：点击可跳转到该仓库详情查看其完整历史，
            而不是就地替换本卡片的曲线（避免引入额外的联动状态） */}
        <QuickRepoList repos={topForTrend} onOpenDetail={onOpenDetail} />
      </ChartCard>

      <ChartCard title="六维对比">
        <CompareRadarChart
          primary={data.items[0] ?? null}
          secondary={data.items[1] ?? null}
          height={320}
        />
        <p className="mt-2 text-[11px] text-faint">
          展示当前榜单前两名的综合对比：{formatInt(data.items[0]?.stars ?? 0)} vs{' '}
          {formatInt(data.items[1]?.stars ?? 0)} star · 增量{' '}
          {formatDelta(data.items[0]?.delta ?? 0)} vs {formatDelta(data.items[1]?.delta ?? 0)}
        </p>
      </ChartCard>
    </div>
  );
}
