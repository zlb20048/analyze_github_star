'use client';

import { useMemo } from 'react';
import type { LanguageStat } from '@/lib/types';
import { cn, formatInt } from '@/lib/utils';
import { Chart, ChartEmpty, useChartTokens, type ChartOption } from './Chart';
import { buildLanguageSlices } from './transforms';

/** 语言分布环形图 props */
export interface LanguageDonutChartProps {
  /** 语言聚合结果（通常来自榜单的 aggregateLanguages） */
  stats: LanguageStat[];
  height?: number | string;
  className?: string;
}

/**
 * 语言分布环形图。
 *
 * 分类规则由转换层保证：最多 8 个扇区（前 7 + 「其他」），
 * null 语言在聚合层已归入「其他」，这里不会出现无名扇区。
 * 环形图中心留空，用来显示仓库总数，避免把中心浪费在装饰上。
 */
export function LanguageDonutChart({ stats, height = 360, className }: LanguageDonutChartProps) {
  const { tokens } = useChartTokens();
  const { slices, total, merged } = useMemo(() => buildLanguageSlices(stats), [stats]);

  const option = useMemo<ChartOption>(() => {
    return {
      tooltip: {
        trigger: 'item',
        formatter: (params: unknown) => {
          const index = (params as { dataIndex?: number }).dataIndex ?? -1;
          const slice = slices[index];
          if (!slice) return '';
          return [
            `<strong>${slice.name}</strong>`,
            `仓库数：${formatInt(slice.value)}（${slice.percent}%）`,
            `Star 合计：${formatInt(slice.stars)}`,
          ].join('<br/>');
        },
      },
      legend: {
        type: 'scroll',
        bottom: 0,
        // 8 个分类在窄屏放不下一行，交给图例自身滚动
        itemWidth: 10,
        itemHeight: 10,
      },
      series: [
        {
          name: '语言分布',
          type: 'pie',
          radius: ['52%', '74%'],
          center: ['50%', '45%'],
          // 避免小扇区标签互相遮挡
          avoidLabelOverlap: true,
          itemStyle: {
            // 用卡片背景色描边形成扇区间隙，比固定白色更适配明暗主题
            borderColor: tokens.surface,
            borderWidth: 2,
          },
          label: {
            show: true,
            color: tokens.muted,
            formatter: '{b} {d}%',
          },
          labelLine: { length: 8, length2: 8 },
          data: slices.map((slice) => ({ name: slice.name, value: slice.value })),
        },
      ],
      // 用 title 做中心文案：ECharts 饼图没有原生的中心标签
      title: {
        text: formatInt(total),
        subtext: '仓库',
        left: '50%',
        top: '38%',
        textAlign: 'center',
        textStyle: { fontSize: 22, fontWeight: 600 },
        subtextStyle: { fontSize: 12 },
      },
    };
  }, [slices, total, tokens]);

  if (slices.length === 0) {
    return (
      <ChartEmpty
        title="暂无语言分布"
        description="当前筛选下没有带语言的仓库，请调整时间窗口或清除筛选。"
        height={height}
        className={className}
      />
    );
  }

  return (
    <div className={cn('space-y-2', className)}>
      {merged > 0 ? (
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          为保持可读性，已将 {merged} 个长尾语言合并为「其他」
        </p>
      ) : null}
      <Chart option={option} height={height} ariaLabel={`语言分布环形图，共 ${slices.length} 个分类`} />
    </div>
  );
}
