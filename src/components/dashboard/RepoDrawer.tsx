'use client';

import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import type { DeltaSource, RepoRecord, SnapshotPoint } from '@/lib/types';
import { cn, formatInt, formatRelativeTime } from '@/lib/utils';
import { formatDelta } from '@/components/charts/transforms';
import { TrendAreaChart } from '@/components/charts/TrendAreaChart';
import { CloseIcon, ExternalLinkIcon, ForkIcon, IssueIcon, StarIcon } from '@/components/ui/icons';

/** 仓库详情抽屉 props */
export interface RepoDrawerProps {
  open: boolean;
  loading: boolean;
  error: string | null;
  repo: RepoRecord | null;
  delta: number | null;
  deltaSource: DeltaSource | null;
  history: SnapshotPoint[];
  onClose: () => void;
  onRetry: () => void;
}

/**
 * 仓库详情抽屉：右侧滑出。
 *
 * 焦点管理：打开时记住触发元素并把焦点移到关闭按钮，Esc 关闭、点击遮罩关闭，
 * Tab/Shift+Tab 在抽屉内部循环（焦点陷阱）；这是因为抽屉在视觉上遮挡了主内容，
 * 键盘与屏幕阅读器用户 Tab 出抽屉边界会落回背后被遮挡的表格行，
 * 造成「看不见却能被聚焦」的可访问性问题；关闭时把焦点还给触发它的那个按钮
 * （而不是默认回到 <body>），用户在表格里按 Esc 关闭详情后能无缝继续用键盘导航。
 * 关闭与打开过程都不修改 URL 查询参数，因此不会丢失筛选与表格滚动位置。
 */
export function RepoDrawer({
  open,
  loading,
  error,
  repo,
  delta,
  deltaSource,
  history,
  onClose,
  onRetry,
}: RepoDrawerProps) {
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  /** 打开抽屉前聚焦的元素（通常是表格里「详情」按钮），关闭时把焦点还给它 */
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    previouslyFocusedRef.current = document.activeElement as HTMLElement | null;
    closeButtonRef.current?.focus();

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      // 焦点陷阱：只在抽屉打开时拦截 Tab，把焦点锁定在对话框内的可聚焦元素之间循环，
      // 避免键盘用户 Tab 到被遮罩挡住、视觉上不可见的背后内容。
      if (e.key === 'Tab' && dialogRef.current) {
        const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])',
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      // 抽屉卸载/关闭时把焦点还给触发它的元素；用 requestAnimationFrame
      // 延后一帧执行，避开抽屉自身 DOM 还在卸载过程中导致 focus() 失效的时序问题。
      requestAnimationFrame(() => previouslyFocusedRef.current?.focus());
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      {/* 遮罩：点击关闭，不接管键盘事件（Esc 由 window 监听统一处理） */}
      <button
        type="button"
        aria-label="关闭详情"
        onClick={onClose}
        className="animate-fade-in absolute inset-0 bg-black/40 backdrop-blur-sm"
      />

      <aside
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="仓库详情"
        className="animate-slide-in-right glass-card relative flex h-full w-full max-w-lg flex-col overflow-hidden rounded-l-2xl"
      >
        <div className="flex items-center justify-between border-b border-line px-5 py-4">
          <h2 className="text-base font-semibold text-ink">仓库详情</h2>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="focus-ring inline-flex size-9 items-center justify-center rounded-lg text-muted hover:bg-surface hover:text-ink"
          >
            <CloseIcon className="size-[18px]" />
          </button>
        </div>

        <div className="thin-scrollbar flex-1 overflow-y-auto px-5 py-4">
          {loading ? <DrawerSkeleton /> : null}

          {!loading && error ? (
            <div className="flex flex-col items-center gap-2 py-10 text-center">
              <p className="text-sm text-danger">{error}</p>
              <button
                type="button"
                onClick={onRetry}
                className="focus-ring rounded-lg bg-gradient-to-r from-accent to-accent-2 px-3.5 py-2 text-[13px] font-medium text-white"
              >
                重试
              </button>
            </div>
          ) : null}

          {!loading && !error && repo ? (
            <div className="space-y-5">
              <div className="flex items-start gap-3">
                {/* eslint-disable-next-line @next/next/no-img-element -- 同表格组件原因，此域名无需 next/image 的优化路径 */}
                <img
                  src={repo.avatarUrl}
                  alt=""
                  width={48}
                  height={48}
                  className="size-12 shrink-0 rounded-xl border border-line"
                />
                <div className="min-w-0">
                  <p className="truncate font-mono text-lg font-semibold text-ink">
                    {repo.fullName}
                  </p>
                  <p className="mt-0.5 text-[13px] leading-relaxed text-muted">
                    {repo.description ?? '暂无描述'}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2 text-center">
                <Metric icon={<StarIcon className="size-3.5" />} label="Star" value={formatInt(repo.stars)} />
                <Metric icon={<ForkIcon className="size-3.5" />} label="Fork" value={formatInt(repo.forks)} />
                <Metric icon={<IssueIcon className="size-3.5" />} label="Issue" value={formatInt(repo.issues)} />
              </div>

              <div className="glass-card rounded-xl px-4 py-3.5">
                <p className="text-xs text-muted">窗口增量</p>
                <p
                  className={cn(
                    'mt-1 font-mono text-xl font-semibold',
                    (delta ?? 0) > 0 && 'text-success',
                    (delta ?? 0) < 0 && 'text-danger',
                  )}
                >
                  {delta === null ? '— 数据不足' : formatDelta(delta)}
                  {deltaSource === 'trending' ? (
                    <span className="ml-2 align-middle rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">
                      官方
                    </span>
                  ) : null}
                </p>
              </div>

              {repo.topics.length > 0 ? (
                <div>
                  <p className="mb-2 text-xs text-muted">Topics</p>
                  <div className="flex flex-wrap gap-1.5">
                    {repo.topics.map((topic) => (
                      <span
                        key={topic}
                        className="rounded-full border border-line px-2.5 py-1 text-xs text-muted"
                      >
                        {topic}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

              <div>
                <p className="mb-2 text-xs text-muted">历史趋势</p>
                <TrendAreaChart points={history} height={240} />
              </div>

              <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-[13px] text-muted">
                <InfoRow label="语言" value={repo.language ?? '未标注'} />
                <InfoRow label="License" value={repo.license ?? '无'} />
                <InfoRow
                  label="创建于"
                  value={repo.createdAt ? formatRelativeTime(repo.createdAt) : '未知'}
                />
                <InfoRow
                  label="最近推送"
                  value={repo.pushedAt ? formatRelativeTime(repo.pushedAt) : '未知'}
                />
              </dl>

              <a
                href={repo.url}
                target="_blank"
                rel="noreferrer noopener"
                className="focus-ring inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-gradient-to-r from-accent to-accent-2 px-4 py-2.5 text-sm font-medium text-white"
              >
                在 GitHub 中打开
                <ExternalLinkIcon className="size-4" />
              </a>
            </div>
          ) : null}
        </div>
      </aside>
    </div>
  );
}

/** 单项统计数字 */
function Metric({ icon, label, value }: { icon: ReactNode; label: string; value: string }) {
  return (
    <div className="glass-card rounded-lg py-3">
      <div className="flex items-center justify-center gap-1 text-faint">{icon}</div>
      <p className="mt-1 font-mono text-base font-semibold text-ink">{value}</p>
      <p className="text-xs text-muted">{label}</p>
    </div>
  );
}

/** 键值信息行 */
function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-2">
      <dt>{label}</dt>
      <dd className="truncate text-right text-ink">{value}</dd>
    </div>
  );
}

/** 抽屉内容骨架屏 */
function DrawerSkeleton() {
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <div className="skeleton size-12 rounded-xl" />
        <div className="flex-1 space-y-2">
          <div className="skeleton h-4 w-2/3 rounded" />
          <div className="skeleton h-3 w-1/2 rounded" />
        </div>
      </div>
      <div className="skeleton h-20 w-full rounded-xl" />
      <div className="skeleton h-48 w-full rounded-xl" />
    </div>
  );
}
