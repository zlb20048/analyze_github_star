'use client';

import type { DashboardData, TimeWindow } from '@/lib/types';
import { formatInt } from '@/lib/utils';
import { cn } from '@/lib/utils';

/** 单个 KPI 卡片的数据形状 */
interface KpiItem {
  key: string;
  label: string;
  value: string;
  hint?: string;
  tone?: 'default' | 'positive' | 'negative';
}

/** KPI 卡片区 props */
export interface KpiCardsProps {
  totals: DashboardData['totals'] | null;
  coverageDays: number;
  loading: boolean;
  /** 当前时间窗口：'all' 窗口不存在「增量」概念，总增量需显示「—」而非 0 */
  window: TimeWindow;
  /**
   * 是否处于历史快照视图。
   * 历史快照只落库了当日排名与总量，没有「窗口增量」的数据来源；
   * 为 true 时增量卡片必须显示「—」，不能把缺失当成 0 展示成「零增长」。
   */
  historical?: boolean;
}

/**
 * 顶部 KPI 概览卡片。
 * 数值来自 service 层已经算好的 `totals`，页面不重新聚合，
 * 保证展示口径与榜单/图表完全一致。
 */
export function KpiCards({ totals, coverageDays, loading, window, historical = false }: KpiCardsProps) {
  if (loading || !totals) {
    return (
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="glass-card rounded-xl px-5 py-4">
            <div className="skeleton h-3.5 w-16 rounded" />
            <div className="skeleton mt-3 h-8 w-24 rounded" />
          </div>
        ))}
      </div>
    );
  }

  // 'all' 窗口语义是「累计 Star」，没有时间增量可言；totals.delta 在该窗口下
  // 恒为各仓库 null 相加的结果（见 service.ts 的 computeDelta），不能直接显示 0，
  // 否则用户会误以为「这一批仓库完全没有增长」。
  const isAllWindow = window === 'all';

  // 历史快照没有增量口径：服务端把所有 delta 置为 null，totals.delta 只是
  // 「null 不加」的结果，若照常渲染会显示 0，误导用户以为该窗口零增长。
  // 因此历史视图优先于 'all' 窗口判断，直接展示「—」并说明原因。
  const deltaUnavailable = historical || isAllWindow;

  const items: KpiItem[] = [
    { key: 'repos', label: '仓库数', value: formatInt(totals.repos) },
    {
      key: 'delta',
      label: '窗口总增量',
      value: deltaUnavailable
        ? '—'
        : `${totals.delta > 0 ? '+' : ''}${formatInt(totals.delta)}`,
      tone: deltaUnavailable
        ? 'default'
        : totals.delta > 0
          ? 'positive'
          : totals.delta < 0
            ? 'negative'
            : 'default',
      hint: historical
        ? '历史快照不含增量'
        : isAllWindow
          ? '累计口径不计算增量'
          : undefined,
    },
    { key: 'stars', label: '总 Star', value: formatInt(totals.stars) },
    { key: 'languages', label: '语言数', value: formatInt(totals.languages) },
    {
      key: 'newRepos',
      label: '新增仓库',
      value: formatInt(totals.newRepos),
      hint: `覆盖 ${coverageDays} 天历史`,
    },
  ];

  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
      {items.map((item) => (
        <div
          key={item.key}
          className="glass-card rounded-xl px-5 py-4 transition hover:border-line-strong"
        >
          <p className="text-[13px] font-medium text-muted">{item.label}</p>
          <p
            className={cn(
              'mt-1.5 font-mono text-3xl font-semibold tabular-nums leading-none',
              item.tone === 'positive' && 'text-success',
              item.tone === 'negative' && 'text-danger',
            )}
          >
            {item.value}
          </p>
          {item.hint ? (
            <p className="mt-1.5 truncate text-xs text-faint">{item.hint}</p>
          ) : null}
        </div>
      ))}
    </div>
  );
}
