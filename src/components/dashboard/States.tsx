'use client';

/** 空态组件 props */
export interface EmptyStateProps {
  title: string;
  description?: string;
  actionLabel?: string;
  onAction?: () => void;
}

/**
 * 通用空态展示。
 * 规格要求「空数据一律带原因与建议操作，不画 0 值图」，
 * 因此榜单、图表区在筛选无结果时都复用这个组件而不是渲染空壳图表。
 */
export function EmptyState({ title, description, actionLabel, onAction }: EmptyStateProps) {
  return (
    <div className="glass-card flex flex-col items-center justify-center gap-2 rounded-xl px-6 py-12 text-center">
      <p className="text-base font-medium text-ink">{title}</p>
      {description ? <p className="max-w-md text-sm leading-relaxed text-muted">{description}</p> : null}
      {actionLabel && onAction ? (
        <button
          type="button"
          onClick={onAction}
          className="focus-ring mt-2 h-9 rounded-lg border border-line px-3.5 text-[13px] font-medium text-accent transition hover:border-accent/40"
        >
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}

import { formatRelativeTime } from '@/lib/utils';

/** 错误态 props */
export interface ErrorStateProps {
  message: string;
  /** 上一次成功获取数据的时间：让用户判断当前是否有可回退的数据 */
  lastSuccessAt?: string | null;
  onRetry: () => void;
  /**
   * 标题文案，默认「加载失败」。
   * 区分「上游暂时不可用」（两条上游都失败、属于服务侧故障）与普通的
   * 网络/解析异常，让用户不会误以为是自己的筛选条件导致了没有数据。
   */
  title?: string;
}

/** 请求失败时的错误提示 + 重试按钮（附带上次成功时间，若存在） */
export function ErrorState({ message, lastSuccessAt, onRetry, title = '加载失败' }: ErrorStateProps) {
  return (
    <div className="glass-card flex flex-col items-center justify-center gap-2 rounded-xl px-6 py-12 text-center">
      <p className="text-base font-medium text-danger">{title}</p>
      <p className="max-w-md text-sm leading-relaxed text-muted">{message}</p>
      {lastSuccessAt ? (
        <p className="text-xs text-faint">
          上次成功获取于 {formatRelativeTime(lastSuccessAt)}
        </p>
      ) : null}
      <button
        type="button"
        onClick={onRetry}
        className="focus-ring mt-2 h-9 rounded-lg bg-gradient-to-r from-accent to-accent-2 px-4 text-[13px] font-medium text-white"
      >
        重试
      </button>
    </div>
  );
}

/** 骨架屏 props：模拟榜单 + 图表的首屏占位 */
export interface SkeletonBoardProps {
  rows?: number;
}

/**
 * 首屏骨架屏。
 * 尺寸与真实的 KPI/图表/表格区保持一致（同样的 grid 列数与卡片高度），
 * 这样数据到达后替换骨架不会引起明显的布局跳动（CLS）。
 */
export function SkeletonBoard({ rows = 6 }: SkeletonBoardProps) {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="glass-card rounded-xl px-5 py-4">
            <div className="skeleton h-3.5 w-14 rounded" />
            <div className="skeleton mt-3 h-8 w-24 rounded" />
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="glass-card rounded-xl p-5">
            <div className="skeleton h-4 w-28 rounded" />
            <div className="skeleton mt-4 h-[400px] w-full rounded-lg" />
          </div>
        ))}
      </div>
      <div className="glass-card overflow-hidden rounded-xl">
        {Array.from({ length: rows }).map((_, i) => (
          <div key={i} className="flex items-center gap-3 border-b border-line/60 px-5 py-3.5 last:border-0">
            <div className="skeleton size-8 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="skeleton h-3 w-1/3 rounded" />
              <div className="skeleton h-2.5 w-1/2 rounded" />
            </div>
            <div className="skeleton h-3 w-12 shrink-0 rounded" />
          </div>
        ))}
      </div>
    </div>
  );
}
