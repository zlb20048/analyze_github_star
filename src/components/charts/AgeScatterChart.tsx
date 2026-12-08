'use client';

import { useMemo } from 'react';
import type { RankedRepo } from '@/lib/types';
import { cn, formatInt } from '@/lib/utils';
import { Chart, ChartEmpty, useChartTokens, type ChartOption } from './Chart';
import { buildAgeScatter, formatDelta, type DeltaTier } from './transforms';

/** 年龄-热度散点图 props */
export interface AgeScatterChartProps {
  repos: RankedRepo[];
  height?: number | string;
  className?: string;
}

/** 四个增量档位的展示顺序与图例文案；阈值与 transforms.ts 保持一致 */
const TIER_DEFINITIONS: Array<{ key: DeltaTier; label: string }> = [
  { key: 'high', label: '高增量（≥1,000）' },
  { key: 'medium', label: '中增量（100–999）' },
  { key: 'low', label: '低增量（1–99）' },
  { key: 'none', label: '增量不足或持平' },
];

/**
 * 仓库年龄-热度散点图。
 *
 * - 横轴：基于 createdAt 推算的仓库年龄（年）；缺少或非法 createdAt 的仓库在转换层被排除，
 *   组件在图表上方显式展示排除数量（规格验证点）。
 * - 纵轴：累计 star，使用对数刻度。star 分布跨 4-5 个数量级，线性轴会让小仓库全部挤在底部。
 *   对数轴无法取 0，star 为 0 的点按 1 绘制，tooltip 中仍显示真实值。
 * - 点颜色按窗口增量档位区分，图例同步标注档位；点大小随 star 微弱增长，
 *   帮助读者在不遮挡小点的前提下感知热门项目。
 */
export function AgeScatterChart({ repos, height = 380, className }: AgeScatterChartProps) {
  const { tokens } = useChartTokens();
  const { points, excluded } = useMemo(() => buildAgeScatter(repos), [repos]);

  /*
   * 单位自适应：热门榜单里的仓库常常只有几天大，横轴若固定用「年」，
   * 刻度会变成 0.005 / 0.01 这类小数，读者根本换算不出天数。
   * 因此当最大年龄不足 1 年时整条轴改用「天」，刻度与提示框同步换算。
   */
  const maxAgeYears = points.reduce((max, point) => Math.max(max, point.ageYears), 0);
  const useDays = maxAgeYears < 1;
  /* 内部数据始终以「年」为单位，只在展示层换算成天，避免影响散点位置与转换层单测 */

  // 只保留有数据的分组，避免图例出现空档位
  const groups = useMemo(
    () =>
      TIER_DEFINITIONS.map((definition) => ({
        ...definition,
        points: points.filter((point) => point.tier === definition.key),
      })).filter((group) => group.points.length > 0),
    [points],
  );

  const option = useMemo<ChartOption>(() => {
    return {
      grid: { left: 8, right: 24, top: 40, bottom: 56, containLabel: true },
      legend: { type: 'scroll', bottom: 0, itemWidth: 12, itemHeight: 12 },
      tooltip: {
        trigger: 'item',
        formatter: (params: unknown) => {
          const index = params as { seriesIndex?: number; dataIndex?: number };
          const group = groups[index.seriesIndex ?? -1];
          const point = group?.points[index.dataIndex ?? -1];
          if (!point) return '';
          return [
            `<strong>${point.fullName}</strong>`,
            `创建日期：${point.createdAt.slice(0, 10)}`,
            `年龄：${useDays ? `${Math.round(point.ageYears * 365)} 天` : `${point.ageYears.toFixed(1)} 年`}`,
            `Star：${formatInt(point.stars)}`,
            `窗口增量：${point.delta === null ? '数据不足' : formatDelta(point.delta)}`,
          ].join('<br/>');
        },
      },
      xAxis: {
        type: 'value',
        name: useDays ? '仓库年龄（天）' : '仓库年龄（年）',
        nameLocation: 'middle',
        nameGap: 30,
        nameTextStyle: { color: tokens.muted },
        min: 0,
        axisLabel: {
          // 刻度与提示框共用同一换算规则，避免轴上写「天」而悬浮提示写「年」
          formatter: (value: unknown) => {
            const years = Number(value);
            return `${useDays ? Math.round(years * 365) : Math.round(years * 10) / 10}`;
          },
        },
      },
      yAxis: {
        type: 'log',
        name: 'Star（对数）',
        nameTextStyle: { color: tokens.muted },
        // 对数轴下限固定为 1，star 为 0 的点由数据侧抬到 1
        min: 1,
        axisLabel: { formatter: (value: unknown) => formatInt(Number(value)) },
      },
      series: groups.map((group) => ({
        name: group.label,
        type: 'scatter',
        data: group.points.map((point) => [point.ageYears, Math.max(1, point.stars)]),
        itemStyle: {
          color: tokens.deltaTiers[group.key],
          opacity: 0.82,
        },
        symbolSize: (value: unknown) => {
          const stars = Array.isArray(value) ? Number(value[1]) : 1;
          // 6-18px 的温和变化：既保留可感知的大小差异，又不让小点难以点击
          return Math.max(6, Math.min(18, 6 + Math.log10(stars + 1) * 2.5));
        },
        emphasis: { focus: 'series' },
      })),
    };
  }, [groups, tokens, useDays]);

  if (points.length === 0) {
    return (
      <ChartEmpty
        title="暂无可绘制的仓库"
        description={
          excluded > 0
            ? `当前筛选下的 ${excluded} 个仓库都缺少创建时间，无法计算年龄。请调整筛选或等待数据补全。`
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
        <p className="text-xs text-amber-600 dark:text-amber-400">
          已排除 {formatInt(excluded)} 个缺少创建时间的仓库
        </p>
      ) : null}
      <Chart
        option={option}
        height={height}
        ariaLabel={`年龄-热度散点图，共 ${points.length} 个仓库${excluded > 0 ? `，排除 ${excluded} 个缺少创建时间的仓库` : ''}`}
      />
    </div>
  );
}
