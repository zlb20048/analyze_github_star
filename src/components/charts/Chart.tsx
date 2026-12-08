'use client';

import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import * as echarts from 'echarts/core';
import {
  BarChart,
  LineChart,
  PieChart,
  RadarChart,
  ScatterChart,
} from 'echarts/charts';
import {
  GridComponent,
  LegendComponent,
  RadarComponent,
  TitleComponent,
  TooltipComponent,
} from 'echarts/components';
import { LegacyGridContainLabel } from 'echarts/features';
import { CanvasRenderer } from 'echarts/renderers';
import { useTheme } from 'next-themes';
import type { ComposeOption, EChartsType } from 'echarts/core';
import type {
  BarSeriesOption,
  LineSeriesOption,
  PieSeriesOption,
  RadarSeriesOption,
  ScatterSeriesOption,
} from 'echarts/charts';
import type {
  GridComponentOption,
  LegendComponentOption,
  RadarComponentOption,
  TitleComponentOption,
  TooltipComponentOption,
} from 'echarts/components';
import { cn } from '@/lib/utils';
import type { DeltaTier } from './transforms';

/**
 * ECharts 按需注册。
 * 只引入本项目实际用到的 5 种图表与 5 个组件，避免把整包 echarts 打进首屏 bundle。
 * 后续新增图表类型时只需在这里补一行，注册是幂等的。
 */
echarts.use([
  BarChart,
  LineChart,
  PieChart,
  RadarChart,
  ScatterChart,
  GridComponent,
  LegendComponent,
  RadarComponent,
  TitleComponent,
  TooltipComponent,
  CanvasRenderer,
  /*
   * ECharts 6 把 grid.containLabel 标记为历史 API，未注册对应特性时会在控制台
   * 打印 "[ECharts] Specified `grid.containLabel` but no `use(LegacyGridContainLabel)`"，
   * 并让 Next 开发徽标显示「1 Issue」。本项目各图表都用 containLabel 自动留白，
   * 因此显式注册这个兼容特性；将来若全部迁移到 grid.outerBounds 可移除。
   */
  LegacyGridContainLabel,
]);

/**
 * 图表 option 类型：由已注册的系列/组件组合而成。
 * 用 ComposeOption 而不是整包 EChartsOption，可以让类型检查与按需引入保持一致。
 */
export type ChartOption = ComposeOption<
  | BarSeriesOption
  | LineSeriesOption
  | PieSeriesOption
  | RadarSeriesOption
  | ScatterSeriesOption
  | GridComponentOption
  | LegendComponentOption
  | RadarComponentOption
  | TitleComponentOption
  | TooltipComponentOption
>;

/** 主题模式 */
export type ChartThemeMode = 'light' | 'dark';

/** 一套图表设计 token，明暗主题各一份 */
export interface ChartTokens {
  /** 分类色板，顺序固定，保证同一数据系列在刷新前后颜色一致 */
  palette: string[];
  text: string;
  muted: string;
  /** 坐标轴线颜色 */
  axis: string;
  /** 网格分割线颜色 */
  splitLine: string;
  /** 图表所在卡片的背景色，用于环形图扇区间隙等「挖空」效果 */
  surface: string;
  tooltipBg: string;
  tooltipBorder: string;
  tooltipText: string;
  /** 散点图的增量档位颜色，与图例一一对应 */
  deltaTiers: Record<DeltaTier, string>;
}

/**
 * 明暗两套 token。
 * 暗色为默认展示风格（见 design.md D8）；亮色不是简单反色：
 * 强调色在浅底上降低饱和度、提高对比度，避免刺眼，同时满足文字可读性。
 */
export const CHART_TOKENS: Record<ChartThemeMode, ChartTokens> = {
  light: {
    palette: ['#0d9488', '#7c3aed', '#0891b2', '#db2777', '#ea580c', '#65a30d', '#2563eb', '#a16207'],
    text: '#18181b',
    muted: '#52525b',
    axis: '#d4d4d8',
    splitLine: '#e4e4e7',
    surface: '#ffffff',
    tooltipBg: 'rgba(255, 255, 255, 0.97)',
    tooltipBorder: '#e4e4e7',
    tooltipText: '#18181b',
    deltaTiers: {
      high: '#0d9488',
      medium: '#7c3aed',
      low: '#0891b2',
      none: '#a1a1aa',
    },
  },
  dark: {
    palette: ['#2dd4bf', '#a78bfa', '#22d3ee', '#f472b6', '#fb923c', '#a3e635', '#60a5fa', '#facc15'],
    text: '#f4f4f5',
    muted: '#a1a1aa',
    axis: '#3f3f46',
    splitLine: '#27272a',
    surface: '#09090b',
    tooltipBg: 'rgba(24, 24, 27, 0.97)',
    tooltipBorder: '#3f3f46',
    tooltipText: '#f4f4f5',
    deltaTiers: {
      high: '#2dd4bf',
      medium: '#a78bfa',
      low: '#22d3ee',
      none: '#71717a',
    },
  },
};

/** 注册到 ECharts 的主题名；用自建 token 而不是内置 light/dark，控制力更强 */
const THEME_NAMES: Record<ChartThemeMode, string> = {
  light: 'github-pulse-light',
  dark: 'github-pulse-dark',
};

/**
 * 构造 ECharts 主题对象。
 *
 * ECharts 主题里的 `categoryAxis` / `valueAxis` 等是「按坐标轴类型的默认样式」，
 * 组件传入的 option 若显式写了颜色会覆盖主题，因此各图表组件刻意不硬编码文字颜色，
 * 统一由这里兜底。这样切换主题时只需重建实例，不必逐个修改 option。
 */
function createTheme(tokens: ChartTokens): Record<string, unknown> {
  // 图表内字号统一在主题里抬高：默认 ECharts 的 12px 中文刻度在大屏上偏小，
  // 卡片放大到两列后文字最多、最需要可读性，因此刻度 12px、图例 12px、提示框 13px。
  const axisCommon = {
    axisLine: { lineStyle: { color: tokens.axis } },
    axisTick: { lineStyle: { color: tokens.axis } },
    axisLabel: { color: tokens.muted, fontSize: 12 },
    splitLine: { lineStyle: { color: tokens.splitLine } },
    nameTextStyle: { color: tokens.muted, fontSize: 12 },
  };

  return {
    color: tokens.palette,
    backgroundColor: 'transparent',
    textStyle: { color: tokens.muted, fontSize: 12 },
    title: {
      textStyle: { color: tokens.text, fontSize: 15 },
      subtextStyle: { color: tokens.muted, fontSize: 12 },
    },
    legend: { textStyle: { color: tokens.muted, fontSize: 12 }, itemGap: 12 },
    tooltip: {
      backgroundColor: tokens.tooltipBg,
      borderColor: tokens.tooltipBorder,
      borderWidth: 1,
      textStyle: { color: tokens.tooltipText, fontSize: 13 },
    },
    categoryAxis: axisCommon,
    valueAxis: axisCommon,
    logAxis: axisCommon,
    timeAxis: axisCommon,
    radar: {
      axisName: { color: tokens.muted, fontSize: 12 },
      splitLine: { lineStyle: { color: tokens.splitLine } },
      splitArea: { areaStyle: { color: ['transparent', 'transparent'] } },
    },
  };
}

/** 主题注册标记：避免每次挂载都重复向 ECharts 注册同一主题 */
let themesRegistered = false;

/** 幂等注册明暗主题 */
function ensureThemes(): void {
  if (themesRegistered) return;
  echarts.registerTheme(THEME_NAMES.light, createTheme(CHART_TOKENS.light));
  echarts.registerTheme(THEME_NAMES.dark, createTheme(CHART_TOKENS.dark));
  themesRegistered = true;
}

/**
 * 读取当前主题对应的 token。
 * resolvedTheme 在首帧为 undefined（next-themes 需要客户端挂载后才知道系统偏好），
 * 此时回退到暗色，与「暗色为默认展示风格」保持一致，也避免 SSR/CSR 首帧闪烁。
 */
export function useChartTokens(): { mode: ChartThemeMode; tokens: ChartTokens } {
  const { resolvedTheme } = useTheme();
  const mode: ChartThemeMode = resolvedTheme === 'light' ? 'light' : 'dark';
  return { mode, tokens: CHART_TOKENS[mode] };
}

/** 基础图表组件 props */
export interface ChartProps {
  option: ChartOption;
  /** 高度：数字按 px 处理，字符串原样使用（支持 '100%' / '32rem'） */
  height?: number | string;
  loading?: boolean;
  className?: string;
  /** 无障碍描述：图表没有可靠的文本替代，由调用方给出数据摘要 */
  ariaLabel?: string;
}

/** 把 height 归一化成 CSS 值 */
function toCssHeight(height: number | string): string {
  return typeof height === 'number' ? `${height}px` : height;
}

/**
 * 把 #rrggbb / #rgb 颜色转成带透明度的 rgba。
 * ECharts 的 LinearGradient / areaStyle 需要 rgba 字符串才能做渐变淡出，
 * 色板本身保持 hex，便于与 Tailwind 的配色对照阅读。
 */
export function withAlpha(color: string, alpha: number): string {
  const hex = color.trim();
  const shortMatch = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(hex);
  const fullMatch = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  const match = fullMatch ?? shortMatch;
  if (!match) return color;
  const [, r, g, b] = match;
  const expand = (part: string) => (part.length === 1 ? part + part : part);
  const toRgb = (part: string) => Number.parseInt(expand(part), 16);
  const safeAlpha = Math.min(1, Math.max(0, alpha));
  return `rgba(${toRgb(r)}, ${toRgb(g)}, ${toRgb(b)}, ${safeAlpha})`;
}

/**
 * ECharts 基础封装。
 *
 * 关键设计：
 * - 实例只在客户端 effect 中创建，SSR 阶段只输出占位容器，避免 `document is not defined`；
 * - 主题切换时销毁并用新主题重建实例（dispose → init → setOption），
 *   比 `setOption` 局部改色更可靠：坐标轴、图例、tooltip 的默认样式都会刷新；
 * - 用 ResizeObserver 监听容器尺寸（面板折叠、网格宽度变化都能触发），
 *   ResizeObserver 不可用时退化为 window resize 监听；
 * - 卸载时断开观察者并 dispose，防止路由切换后实例泄漏。
 */
export function Chart({
  option,
  height = 320,
  loading = false,
  className,
  ariaLabel,
}: ChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const instanceRef = useRef<EChartsType | null>(null);
  /** option 与 loading 放入 ref，主题重建实例后可以立即恢复最新状态 */
  const optionRef = useRef(option);
  const loadingRef = useRef(loading);
  const { mode, tokens } = useChartTokens();

  optionRef.current = option;
  loadingRef.current = loading;

  // 主题变化时重建实例：确保主题层默认样式全部生效
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;

    ensureThemes();
    const chart = echarts.init(element, THEME_NAMES[mode], { renderer: 'canvas' });
    instanceRef.current = chart;
    chart.setOption(optionRef.current, { notMerge: true });

    if (loadingRef.current) {
      chart.showLoading('default', {
        text: '加载中…',
        color: tokens.palette[0],
        textColor: tokens.muted,
        maskColor: 'transparent',
      });
    }

    const handleResize = () => chart.resize();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(handleResize);
      observer.observe(element);
    } else if (typeof window !== 'undefined') {
      window.addEventListener('resize', handleResize);
    }

    return () => {
      observer?.disconnect();
      if (!observer && typeof window !== 'undefined') {
        window.removeEventListener('resize', handleResize);
      }
      chart.dispose();
      instanceRef.current = null;
    };
    // tokens 跟随 mode 变化，无需单独声明依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  // option 更新：使用 notMerge，避免上一次数据较多的图残留旧系列
  useEffect(() => {
    instanceRef.current?.setOption(option, { notMerge: true });
  }, [option]);

  // loading 切换
  useEffect(() => {
    const chart = instanceRef.current;
    if (!chart) return;
    if (loading) {
      chart.showLoading('default', {
        text: '加载中…',
        color: tokens.palette[0],
        textColor: tokens.muted,
        maskColor: 'transparent',
      });
    } else {
      chart.hideLoading();
    }
  }, [loading, tokens]);

  return (
    <div
      ref={containerRef}
      className={cn('w-full', className)}
      style={{ height: toCssHeight(height) }}
      role="img"
      aria-label={ariaLabel}
    />
  );
}

/** 空态 / 占位卡片 props */
export interface ChartEmptyProps {
  /** 主标题，例如「暂无增量数据」 */
  title: string;
  /** 说明与建议操作，例如「请调整时间窗口或清除筛选」 */
  description?: string;
  height?: number | string;
  className?: string;
  /** 可选的额外内容，例如「清除筛选」按钮 */
  children?: ReactNode;
}

/**
 * 统一的空态展示。
 * 规格要求任何图表在数据为空时显示「带原因与建议操作」的空态，而不是 0 值图形；
 * 抽成共享组件可以保证所有图表的空态文案结构与视觉一致。
 */
export function ChartEmpty({
  title,
  description,
  height = 320,
  className,
  children,
}: ChartEmptyProps) {
  return (
    <div
      className={cn(
        'flex w-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-zinc-300 px-6 text-center dark:border-zinc-700',
        className,
      )}
      style={{ height: toCssHeight(height) }}
    >
      <p className="text-sm font-medium text-zinc-700 dark:text-zinc-200">{title}</p>
      {description ? (
        <p className="max-w-sm text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">{description}</p>
      ) : null}
      {children}
    </div>
  );
}
