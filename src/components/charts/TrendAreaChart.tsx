'use client';

import { useMemo } from 'react';
import { graphic } from 'echarts/core';
import type { SnapshotPoint } from '@/lib/types';
import { cn, formatCount, formatInt } from '@/lib/utils';
import { Chart, ChartEmpty, useChartTokens, withAlpha, type ChartOption } from './Chart';
import { buildTrendSeries } from './transforms';

/** 单仓库趋势面积图 props */
export interface TrendAreaChartProps {
  /** 该仓库的历史快照，顺序不限（转换层会按日期排序） */
  points: SnapshotPoint[];
  height?: number | string;
  className?: string;
}

/**
 * 单仓库历史趋势面积图。
 *
 * 规格要求：快照不足 2 个点时显示「历史数据积累中」占位，不得绘制平线。
 * 这里在转换层判断 hasEnough，组件在渲染图表之前就返回占位卡片，
 * 因此 ECharts 实例根本不会创建，也就不存在「只有 1 个点的折线图」。
 *
 * 纵轴使用 scale: true 而不是从 0 开始：一周内 star 的变化通常只有总量的几个百分点，
 * 零基线会把真实增长压成一条水平线，与「不得绘制平线」的初衷相悖；
 * tooltip 仍展示精确数值，读者不会因纵轴截断而误读绝对值。
 */
export function TrendAreaChart({ points, height = 320, className }: TrendAreaChartProps) {
  const { tokens } = useChartTokens();
  const series = useMemo(() => buildTrendSeries(points), [points]);

  const option = useMemo<ChartOption>(() => {
    const color = tokens.palette[0];
    return {
      grid: { left: 8, right: 24, top: 24, bottom: 8, containLabel: true },
      tooltip: {
        trigger: 'axis',
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [params];
          const index = (list[0] as { dataIndex?: number } | undefined)?.dataIndex ?? -1;
          if (index < 0 || index >= series.dates.length) return '';
          return [
            `<strong>${series.dates[index]}</strong>`,
            `Star：${formatInt(series.stars[index])}`,
            `Fork：${formatInt(series.forks[index])}`,
            `Issue：${formatInt(series.issues[index])}`,
          ].join('<br/>');
        },
      },
      xAxis: {
        type: 'category',
        boundaryGap: false,
        data: series.dates,
        // 只显示 MM-DD，年份对短期趋势没有信息量且会让标签拥挤
        axisLabel: { formatter: (value: unknown) => String(value).slice(5) },
      },
      yAxis: {
        type: 'value',
        scale: true,
        axisLabel: { formatter: (value: unknown) => formatCount(Number(value)) },
      },
      series: [
        {
          name: '累计 Star',
          type: 'line',
          data: series.stars,
          showSymbol: true,
          symbol: 'circle',
          symbolSize: 5,
          lineStyle: { width: 2, color },
          itemStyle: { color },
          // 面积渐变从主色淡出到透明，避免大面积实色压过坐标轴文字
          areaStyle: {
            color: new graphic.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: withAlpha(color, 0.35) },
              { offset: 1, color: withAlpha(color, 0.02) },
            ]),
          },
        },
      ],
    };
  }, [series, tokens]);

  if (!series.hasEnough) {
    const description =
      series.dates.length === 1
        ? `已记录 1 个快照（${series.dates[0]}），至少需要 2 个每日快照才能绘制趋势；预计明天可以展示。`
        : '暂无该仓库的快照记录；至少需要 2 个每日快照才能绘制趋势，预计首次采集后 2 天可用。';
    return <ChartEmpty title="历史数据积累中" description={description} height={height} className={className} />;
  }

  return (
    <div className={cn('space-y-2', className)}>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">共 {series.dates.length} 个快照点</p>
      <Chart
        option={option}
        height={height}
        ariaLabel={`仓库 star 趋势面积图，共 ${series.dates.length} 个数据点`}
      />
    </div>
  );
}
