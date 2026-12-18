'use client';

import type { RankingDimension, TimeWindow } from '@/lib/types';
import {
  DIMENSION_LABELS,
  DIMENSIONS,
  TIME_WINDOWS,
  WINDOWS,
  cn,
  formatRelativeTime,
} from '@/lib/utils';
import { isWindowSupportedForHistorical } from './historical-window';
import { ThemeToggle } from '@/components/ui/ThemeToggle';
import {
  AlertIcon,
  CameraIcon,
  HistoryIcon,
  PulseIcon,
  RefreshIcon,
} from '@/components/ui/icons';

/** 顶部工具栏 props */
export interface ToolbarProps {
  window: TimeWindow;
  dimension: RankingDimension;
  /** 数据最后更新时间（ISO），首次加载完成前为空 */
  updatedAt?: string;
  /** 上游缓存过期标记 */
  stale: boolean;
  /** 是否正在请求榜单 */
  loading: boolean;
  /** 是否正在写入快照 */
  snapshotting: boolean;
  /**
   * 上游数据源整体不可用（degraded）。
   * 优先级高于 stale：stale 只是「展示的是过期缓存」，upstreamDown 则代表
   * 当前完全没有可信数据，徽标需要明确告知用户这是服务侧故障而非数据恰好为空。
   */
  upstreamDown?: boolean;
  onWindowChange: (window: TimeWindow) => void;
  onDimensionChange: (dimension: RankingDimension) => void;
  onRefresh: () => void;
  onSnapshot: () => void;
  /**
   * 可选的历史快照日期列表（`YYYY-MM-DD`，降序）。
   * 来自 `GET /api/snapshot-dates`；为空表示本地还没有任何快照，
   * 此时工具栏完全不渲染历史日期控件，避免出现一个只能选「实时」的空下拉。
   */
  availableDates: string[];
  /** 当前正在查看的历史快照日期；null 表示实时视图 */
  historicalDate: string | null;
  /** 选择历史日期；传 null 表示切回实时视图 */
  onSelectDate: (date: string | null) => void;
  /**
   * 是否禁用「快照」按钮。
   * 历史视图下再写快照没有意义（写入的是「此刻」的数据，不是选中日期），
   * 因此由页面显式禁用以防误操作；与 `snapshotting` 是并列关系。
   */
  snapshotDisabled?: boolean;
  /**
   * 「快照」按钮被禁用时的替代提示文案（可选）。
   * 默认文案假设原因是「历史视图」；按钮因服务端令牌保护被禁用时，
   * 页面会传入更准确的说明，避免 tooltip 与真实原因不符。
   */
  snapshotDisabledHint?: string;
  /**
   * 最近一次快照的元数据补全统计（可选）。
   * 若页面已有等价的 toast 文案可忽略；保留此 prop 供需要展示补全详情的调用方使用。
   */
  snapshotEnrichment?: { attempted: number; succeeded: number; failed: number } | null;
}

/** 历史日期选项文案：统一显示 `MM-DD`，当天追加「今天」标记，title 里保留完整日期 */
function formatDateOption(date: string): { text: string; title: string } {
  const today = new Date().toISOString().slice(0, 10);
  return {
    text: date === today ? `${date.slice(5)} · 今天` : date.slice(5),
    title: date,
  };
}

/**
 * 顶部工具栏。
 *
 * 布局策略：品牌与操作区在桌面两端对齐，中间放窗口/维度分段控件；
 * 窄屏统一换行，分段控件允许自身横向滚动（容器 overflow-x-auto），
 * 页面级不会出现横向滚动条。
 */
export function Toolbar({
  window,
  dimension,
  updatedAt,
  stale,
  loading,
  snapshotting,
  upstreamDown = false,
  onWindowChange,
  onDimensionChange,
  onRefresh,
  onSnapshot,
  availableDates,
  historicalDate,
  onSelectDate,
  snapshotDisabled = false,
  snapshotDisabledHint,
}: ToolbarProps) {
  // 深链里的日期可能已不在最近 90 天列表里（例如快照被清理）；把它并入选项，
  // 否则受控下拉的 value 找不到对应 option，会显示成第一项「实时」而与真实状态不符。
  const dateOptions =
    historicalDate && !availableDates.includes(historicalDate)
      ? [historicalDate, ...availableDates]
      : availableDates;

  return (
    <header className="glass-card sticky top-3 z-30 rounded-2xl px-4 py-4 sm:px-6">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        {/* 品牌区 */}
        <div className="flex min-w-0 items-center gap-3">
          <span className="relative flex size-11 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-accent to-accent-2 text-white shadow-lg shadow-accent/20">
            <PulseIcon className="size-5.5" strokeWidth={2.2} />
          </span>
          <div className="min-w-0">
            <h1 className="flex items-baseline gap-2 text-xl font-semibold tracking-tight">
              <span className="gradient-text">GitHub Pulse</span>
              <span className="hidden text-sm font-normal text-faint sm:inline">
                热度仪表盘
              </span>
            </h1>
            <p className="truncate text-[13px] text-muted">
              {WINDOWS[window].label} · 热门样本与历史快照
            </p>
          </div>
        </div>

        {/* 窗口切换 */}
        <div
          className="thin-scrollbar -mx-1 max-w-full overflow-x-auto px-1"
          role="group"
          aria-label="时间窗口"
        >
          <div className="flex items-center gap-1 rounded-xl border border-line bg-surface/50 p-1">
            {TIME_WINDOWS.map((item) => {
              const active = item === window;
              // 历史快照只落库 daily/weekly/monthly：禁用而不是隐藏「全部」，
              // 保持分段控件布局稳定，并用 title 解释为什么当前不可点。
              const disabledInHistory =
                historicalDate != null && !isWindowSupportedForHistorical(item);
              return (
                <button
                  key={item}
                  type="button"
                  aria-pressed={active}
                  disabled={disabledInHistory}
                  aria-disabled={disabledInHistory}
                  title={disabledInHistory ? '历史快照不支持「全部时间」窗口' : undefined}
                  onClick={() => onWindowChange(item)}
                  className={cn(
                    'focus-ring whitespace-nowrap rounded-lg px-3.5 py-2 text-[13px] font-medium transition',
                    active
                      ? 'bg-gradient-to-r from-accent to-accent-2 text-white shadow-sm shadow-accent/25'
                      : 'text-muted hover:bg-surface hover:text-ink',
                    disabledInHistory && 'cursor-not-allowed opacity-40 hover:bg-transparent hover:text-muted',
                  )}
                >
                  {WINDOWS[item].short}
                </button>
              );
            })}
          </div>
        </div>

        {/* 维度切换 */}
        <div
          className="thin-scrollbar -mx-1 max-w-full overflow-x-auto px-1"
          role="group"
          aria-label="榜单维度"
        >
          <div className="flex items-center gap-1 rounded-xl border border-line bg-surface/50 p-1">
            {DIMENSIONS.map((item) => {
              const active = item === dimension;
              return (
                <button
                  key={item}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onDimensionChange(item)}
                  className={cn(
                    'focus-ring whitespace-nowrap rounded-lg px-3 py-2 text-[13px] font-medium transition',
                    active
                      ? 'bg-accent-soft text-accent'
                      : 'text-muted hover:bg-surface hover:text-ink',
                  )}
                >
                  {DIMENSION_LABELS[item]}
                </button>
              );
            })}
          </div>
        </div>

        {/*
          历史快照入口：只在确实有快照日期时渲染。
          用原生 select 而不是自绘下拉，是为了保住键盘操作与移动端原生选择器；
          视觉上沿用窗口/维度控件的边框与高度，避免引入新的设计语言。
        */}
        {availableDates.length > 0 ? (
          <div
            className={cn(
              'flex items-center gap-1.5 rounded-xl border px-2.5 py-1 transition',
              historicalDate
                ? 'border-accent/50 bg-accent-soft/60 text-accent'
                : 'border-line bg-surface/50 text-muted',
            )}
          >
            <HistoryIcon className="size-4 shrink-0" />
            <span className="whitespace-nowrap text-[13px] font-medium">历史快照</span>
            <select
              aria-label="历史快照"
              value={historicalDate ?? ''}
              onChange={(event) => onSelectDate(event.target.value || null)}
              className={cn(
                'focus-ring h-9 cursor-pointer rounded-lg bg-transparent pr-1 text-[13px] font-medium outline-none',
                historicalDate ? 'text-accent' : 'text-ink',
              )}
            >
              <option value="">实时</option>
              {dateOptions.map((date) => {
                const option = formatDateOption(date);
                return (
                  <option key={date} value={date} title={option.title}>
                    {option.text}
                  </option>
                );
              })}
            </select>
          </div>
        ) : null}

        {/* 右侧操作区 */}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {/*
            更新时间 / stale 徽标：此前用 `hidden sm:block` 在移动端完全隐藏，
            但「上次更新于」与过期提示是规格要求的常驻状态信息，不应该只有桌面端能看到；
            窄屏改为单独占一行左对齐，避免和右侧按钮挤在一起换行错位。
          */}
          <div className="mr-1 w-full text-left text-xs leading-relaxed text-muted sm:order-none sm:w-auto sm:text-right">
            {historicalDate ? (
              // 历史视图没有「实时 / 已过期」概念：更新时间描述的是此刻的实时数据，
              // 与选中日期并列展示只会让用户误以为快照是刚更新的，因此整块替换。
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-1 font-medium text-accent">
                  <HistoryIcon className="size-3.5" />
                  历史快照 · <span className="font-mono">{historicalDate}</span>
                </span>
                <button
                  type="button"
                  onClick={() => onSelectDate(null)}
                  className="focus-ring rounded-full border border-line px-2.5 py-1 font-medium text-muted transition hover:border-line-strong hover:text-ink"
                >
                  返回实时
                </button>
              </div>
            ) : upstreamDown ? (
              // 上游完全不可用：不能再用绿色「实时」误导用户，直接给出故障徽标，
              // 具体的重试入口交给页面主体的 ErrorState，这里只负责状态可见性。
              <span className="inline-flex items-center gap-1.5 rounded-full bg-danger/10 px-2.5 py-1 font-medium text-danger">
                <AlertIcon className="size-3.5" />
                上游异常
              </span>
            ) : stale ? (
              // 规格要求过期提示为完整一句「数据可能已过期 · 上次更新于 <时间>」，
              // 不拆成徽标 + 时间两行，避免用户只看到徽标而忽略具体时间。
              <span
                className="inline-flex items-center gap-1.5 rounded-full bg-warning/10 px-2.5 py-1 font-medium text-warning"
                title={
                  updatedAt
                    ? new Date(updatedAt).toLocaleString('zh-CN', { hour12: false })
                    : undefined
                }
              >
                <AlertIcon className="size-3.5" />
                数据可能已过期 · 上次更新于{' '}
                <span className="font-mono">
                  {updatedAt ? formatRelativeTime(updatedAt) : '未知'}
                </span>
              </span>
            ) : (
              <>
                <div className="flex items-center justify-start gap-1.5 sm:justify-end">
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-success/10 px-2.5 py-1 font-medium text-success">
                    <span className="size-1.5 rounded-full bg-success" />
                    实时
                  </span>
                </div>
                <div className="mt-1 whitespace-nowrap">
                  更新于{' '}
                  <span
                    className="font-mono"
                    title={
                      updatedAt
                        ? new Date(updatedAt).toLocaleString('zh-CN', { hour12: false })
                        : undefined
                    }
                  >
                    {updatedAt ? formatRelativeTime(updatedAt) : '等待数据…'}
                  </span>
                </div>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            aria-label="刷新榜单数据"
            title="刷新榜单数据"
            className="focus-ring inline-flex size-10 items-center justify-center rounded-lg border border-line bg-surface/60 text-muted transition hover:border-line-strong hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshIcon className={cn('size-[18px]', loading && 'animate-spin')} />
          </button>

          <button
            type="button"
            onClick={onSnapshot}
            disabled={snapshotting || snapshotDisabled}
            aria-disabled={snapshotting || snapshotDisabled}
            title={
              snapshotDisabled
                ? (snapshotDisabledHint ?? '历史快照视图下不可写入快照，请先返回实时')
                : '抓取当前榜单并写入本地快照'
            }
            className="focus-ring inline-flex h-10 items-center gap-1.5 rounded-lg border border-line bg-surface/60 px-3.5 text-[13px] font-medium text-muted transition hover:border-line-strong hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
          >
            <CameraIcon className={cn('size-[18px]', snapshotting && 'animate-pulse')} />
            <span>{snapshotting ? '写入中…' : '快照'}</span>
          </button>

          <ThemeToggle />
        </div>
      </div>
    </header>
  );
}
