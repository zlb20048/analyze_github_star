'use client';

import { useMemo } from 'react';
import type { RankedRepo } from '@/lib/types';
import { cn } from '@/lib/utils';
import { Chart, ChartEmpty, useChartTokens, withAlpha, type ChartOption } from './Chart';
import { buildRadarComparison } from './transforms';

/** 双仓库对比雷达图 props */
export interface CompareRadarChartProps {
  /** 主仓库；为空时组件显示空态 */
  primary?: RankedRepo | null;
  /** 对比仓库；只选一个仓库时传 null/undefined，组件会提示再选一个 */
  secondary?: RankedRepo | null;
  height?: number | string;
  className?: string;
}

/**
 * 双仓库对比雷达图。
 *
 * 6 个维度与归一化公式见 transforms.ts（窗口增量 / 总 Star / Fork 比 /
 * 近期活跃度 / 社区规模 / 新鲜度，均为固定基准的 0-100 分）。
 * 这里只负责把分值画成两组多边形，并在 tooltip 里展示原始值——
 * 归一化分数便于跨维比较，但用户真正关心的是「多少 star / 多少天前推送」。
 *
 * 只选一个仓库时仍然正常绘制单组数据（规格要求），并给出「再选一个仓库进行对比」提示。
 */
export function CompareRadarChart({
  primary,
  secondary,
  height = 380,
  className,
}: CompareRadarChartProps) {
  const { tokens } = useChartTokens();
  const comparison = useMemo(
    () => buildRadarComparison([primary, secondary]),
    [primary, secondary],
  );

  const option = useMemo<ChartOption>(() => {
    return {
      legend: { type: 'scroll', bottom: 0, itemWidth: 12, itemHeight: 12 },
      tooltip: {
        trigger: 'item',
        formatter: (params: unknown) => {
          const first = Array.isArray(params) ? params[0] : params;
          const payload = first as { seriesName?: string; value?: unknown };
          const current = comparison.series.find((item) => item.name === payload.seriesName);
          if (!current) return '';
          const values = Array.isArray(payload.value) ? payload.value : current.values;
          const lines = comparison.dimensions.map(
            (dimension, index) =>
              `${dimension}：${current.rawText[index]}（${Math.round(Number(values[index] ?? 0))} 分）`,
          );
          return [`<strong>${current.name}</strong>`, ...lines].join('<br/>');
        },
      },
      radar: {
        center: ['50%', '46%'],
        radius: '62%',
        splitNumber: 4,
        indicator: comparison.dimensions.map((name) => ({ name, max: 100 })),
        axisName: { color: tokens.muted, fontSize: 12 },
      },
      series: [
        {
          type: 'radar',
          symbolSize: 4,
          data: comparison.series.map((item, index) => {
            const color = tokens.palette[index % tokens.palette.length];
            return {
              name: item.name,
              value: item.values,
              lineStyle: { width: 2, color },
              itemStyle: { color },
              areaStyle: { color: withAlpha(color, 0.18) },
            };
          }),
        },
      ],
    };
  }, [comparison, tokens]);

  if (comparison.series.length === 0) {
    return (
      <ChartEmpty
        title="尚未选择仓库"
        description="从榜单或图表中选择仓库后，这里会展示 6 个维度的归一化对比。"
        height={height}
        className={className}
      />
    );
  }

  return (
    <div className={cn('space-y-2', className)}>
      {comparison.series.length === 1 ? (
        <p className="text-xs text-zinc-500 dark:text-zinc-400">再选一个仓库进行对比</p>
      ) : null}
      <Chart
        option={option}
        height={height}
        ariaLabel={`仓库对比雷达图：${comparison.series.map((item) => item.name).join(' 对 ')}`}
      />
    </div>
  );
}
