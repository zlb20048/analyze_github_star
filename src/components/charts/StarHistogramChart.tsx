'use client';

import { useMemo } from 'react';
import type { RankedRepo } from '@/lib/types';
import { cn, formatInt } from '@/lib/utils';
import { Chart, ChartEmpty, useChartTokens, type ChartOption } from './Chart';
import { buildStarHistogram } from './transforms';

/** star 分布直方图 props */
export interface StarHistogramChartProps {
  repos: RankedRepo[];
  height?: number | string;
  className?: string;
}

/**
 * star 对数分箱直方图。
 *
 * 分箱边界固定为 0/100/500/1k/5k/10k/50k/100k+（见 transforms.ts），
 * 依据是 GitHub 常见 star 量级：既能保留 0-100 的小项目分箱，
 * 也不会让 100k+ 的顶级仓库把其他区间压成看不见的柱子。
 * 计数柱状图用线性高度（计数本身是等距量），而不是对数高度——
 * 对数高度会让 1 个仓库和 10 个仓库看起来接近，误导分布判断。
 */
export function StarHistogramChart({ repos, height = 360, className }: StarHistogramChartProps) {
  const { tokens } = useChartTokens();
  const bins = useMemo(() => buildStarHistogram(repos), [repos]);
  const total = useMemo(() => bins.reduce((sum, bin) => sum + bin.count, 0), [bins]);

  const option = useMemo<ChartOption>(() => {
    return {
      grid: { left: 8, right: 16, top: 32, bottom: 8, containLabel: true },
      tooltip: {
        trigger: 'item',
        formatter: (params: unknown) => {
          const index = (params as { dataIndex?: number }).dataIndex ?? -1;
          const bin = bins[index];
          if (!bin) return '';
          const sampleText = bin.samples.length > 0 ? bin.samples.join('、') : '无';
          return [
            `区间：<strong>${bin.label} stars</strong>`,
            `仓库数：${formatInt(bin.count)}`,
            `示例：${sampleText}`,
          ].join('<br/>');
        },
      },
      xAxis: {
        type: 'category',
        data: bins.map((bin) => bin.label),
        axisLabel: { interval: 0, fontSize: 11 },
      },
      yAxis: {
        type: 'value',
        minInterval: 1, // 仓库数是整数，避免出现 0.5 这种刻度
        axisLabel: { formatter: (value: unknown) => formatInt(Number(value)) },
      },
      series: [
        {
          name: '仓库数',
          type: 'bar',
          barMaxWidth: 44,
          data: bins.map((bin) => bin.count),
          itemStyle: {
            color: tokens.palette[2],
            borderRadius: [4, 4, 0, 0],
          },
          label: {
            show: true,
            position: 'top',
            color: tokens.muted,
            // 0 值不显示标签，避免一排 0 造成视觉噪音
            formatter: (params: unknown) => {
              const value = Number((params as { value?: unknown }).value ?? 0);
              return value > 0 ? formatInt(value) : '';
            },
          },
        },
      ],
    };
  }, [bins, tokens]);

  if (total === 0) {
    return (
      <ChartEmpty
        title="暂无 star 分布"
        description="当前筛选下没有仓库，请调整时间窗口或清除筛选。"
        height={height}
        className={className}
      />
    );
  }

  return (
    <div className={cn('space-y-2', className)}>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">共 {formatInt(total)} 个仓库，按 star 量级分箱</p>
      <Chart option={option} height={height} ariaLabel={`star 分布直方图，共 ${total} 个仓库`} />
    </div>
  );
}
