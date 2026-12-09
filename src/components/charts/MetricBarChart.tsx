'use client';

import { useMemo } from 'react';
import type { RankedRepo } from '@/lib/types';
import { cn, formatCount, formatInt } from '@/lib/utils';
import { Chart, ChartEmpty, useChartTokens, type ChartOption } from './Chart';
import { buildMetricBars, formatDelta, type BarMetric } from './transforms';

/** 排行条形图 props */
export interface MetricBarChartProps {
  /** 榜单仓库；组件内部只取前 limit 个有该口径度量的记录 */
  repos: RankedRepo[];
  /** 度量口径：窗口增量（增量榜）或 Star 总数（新星仓库榜），默认增量 */
  metric?: BarMetric;
  /** 展示条数上限，默认 20（与规格场景一致） */
  limit?: number;
  height?: number | string;
  className?: string;
}

/** 每种度量对应的展示文案，避免散落的 if-else 与文案漂移 */
const METRIC_COPY: Record<
  BarMetric,
  { seriesName: string; axisLabel: string; format: (value: number) => string; emptyTitle: string }
> = {
  delta: {
    seriesName: '窗口增量',
    axisLabel: '增量',
    format: formatDelta,
    emptyTitle: '暂无增量数据',
  },
  stars: {
    seriesName: 'Star 总数',
    axisLabel: 'Star',
    format: (value: number) => formatInt(value),
    emptyTitle: '暂无 Star 数据',
  },
};

/**
 * 排行条形图（水平），按度量口径绘制窗口增量或 Star 总数。
 *
 * 为什么两种口径共用一个组件：「新星仓库」维度的排序字段就是总 star，
 * 而这批仓库大多来自 Search、没有 Trending 增量、快照历史也不足，
 * 若继续用增量口径，图表必然全空而表格却有数据——同一页面出现两种结论。
 * 两者的差异只在取值与文案，绘图逻辑完全相同，因此用一个 metric 参数切换。
 *
 * 尺度说明：使用线性轴。规格要求「条长与度量成正比」，且同一窗口的度量单位一致，
 * 线性尺度最符合直觉；对数轴会放大微小数值的视觉差异，反而误导。
 *
 * 0 / 负值：转换层已把它们抬到最小可见长度并标记 nonPositive，
 * 这里用中性灰提示「有记录但不佳」，标签仍显示真实数值（含负号）。
 */
export function MetricBarChart({
  repos,
  metric = 'delta',
  limit = 20,
  height = 360,
  className,
}: MetricBarChartProps) {
  const { tokens } = useChartTokens();
  const { entries, excluded } = useMemo(
    () => buildMetricBars(repos, limit, metric),
    [repos, limit, metric],
  );
  const copy = METRIC_COPY[metric];

  const option = useMemo<ChartOption>(() => {
    const names = entries.map((entry) => entry.fullName);
    return {
      grid: { left: 8, right: 64, top: 8, bottom: 8, containLabel: true },
      tooltip: {
        trigger: 'item',
        formatter: (params: unknown) => {
          const index = (params as { dataIndex?: number }).dataIndex ?? -1;
          const entry = entries[index];
          if (!entry) return '';
          return `${entry.fullName}<br/>${copy.axisLabel}：<strong>${copy.format(entry.metricValue)}</strong>`;
        },
      },
      xAxis: {
        type: 'value',
        axisLabel: {
          // 未知类型的入参来自 ECharts，统一转数字后再格式化
          formatter: (value: unknown) => formatCount(Number(value)),
        },
      },
      yAxis: {
        type: 'category',
        inverse: true, // 最大值排在最上方，符合排行榜阅读习惯
        data: names,
        axisLabel: {
          // 仓库全名可能很长，坐标轴截断显示，完整名称在 tooltip 中给出
          width: 190,
          overflow: 'truncate',
        },
      },
      series: [
        {
          name: copy.seriesName,
          type: 'bar',
          barMaxWidth: 16,
          data: entries.map((entry) => ({
            value: entry.value,
            itemStyle: {
              color: entry.nonPositive ? tokens.deltaTiers.none : tokens.palette[0],
              borderRadius: [0, 4, 4, 0],
            },
          })),
          label: {
            show: true,
            position: 'right',
            color: tokens.muted,
            formatter: (params: unknown) => {
              const index = (params as { dataIndex?: number }).dataIndex ?? -1;
              return entries[index] ? copy.format(entries[index].metricValue) : '';
            },
          },
        },
      ],
    };
  }, [entries, copy, tokens]);

  if (entries.length === 0) {
    return (
      <ChartEmpty
        title={copy.emptyTitle}
        description={
          excluded > 0
            ? `当前筛选下的 ${excluded} 个仓库都没有可用的${copy.axisLabel}记录，请调整时间窗口或清除筛选。`
            : '当前筛选下没有仓库，请调整时间窗口或清除筛选。'
        }
        height={height}
        className={className}
      />
    );
  }

  return (
    <div className={cn('space-y-2', className)}>
      {excluded > 0 ? (
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          已排除 {formatInt(excluded)} 个{copy.axisLabel}数据不足的仓库
        </p>
      ) : null}
      <Chart
        option={option}
        height={height}
        ariaLabel={`${copy.axisLabel}排行条形图，共 ${entries.length} 个仓库`}
      />
    </div>
  );
}
