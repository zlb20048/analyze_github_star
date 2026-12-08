'use client';

import { useMemo } from 'react';
import type { RankedRepo } from '@/lib/types';
import { cn, formatCount, formatInt } from '@/lib/utils';
import { Chart, ChartEmpty, useChartTokens, type ChartOption } from './Chart';
import { buildDeltaBars, formatDelta } from './transforms';

/** 增量排行条形图 props */
export interface DeltaBarChartProps {
  /** 榜单仓库；组件内部只取前 limit 个有有效增量的记录 */
  repos: RankedRepo[];
  /** 展示条数上限，默认 20（与规格场景一致） */
  limit?: number;
  height?: number | string;
  className?: string;
}

/**
 * 增量排行条形图（水平）。
 *
 * 尺度说明：使用线性轴。规格要求「条长与增量成正比」，且同一窗口的增量单位一致，
 * 线性尺度最符合直觉；对数轴会放大微小增量的视觉差异，反而误导。
 *
 * 0 / 负增量：转换层已把它们抬到最小可见长度并标记 nonPositive，
 * 这里用中性灰提示「有记录但增量不佳」，标签仍显示真实数值（含负号）。
 */
export function DeltaBarChart({ repos, limit = 20, height = 360, className }: DeltaBarChartProps) {
  const { tokens } = useChartTokens();
  const { entries, excluded } = useMemo(() => buildDeltaBars(repos, limit), [repos, limit]);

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
          return `${entry.fullName}<br/>增量：<strong>${formatDelta(entry.delta)}</strong>`;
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
          name: '窗口增量',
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
              return entries[index] ? formatDelta(entries[index].delta) : '';
            },
          },
        },
      ],
    };
  }, [entries, tokens]);

  if (entries.length === 0) {
    return (
      <ChartEmpty
        title="暂无增量数据"
        description={
          excluded > 0
            ? `当前筛选下的 ${excluded} 个仓库都没有可用的增量记录，请调整时间窗口或清除筛选。`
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
          已排除 {formatInt(excluded)} 个增量数据不足的仓库
        </p>
      ) : null}
      <Chart
        option={option}
        height={height}
        ariaLabel={`增量排行条形图，共 ${entries.length} 个仓库`}
      />
    </div>
  );
}
