'use client';

import type { LanguageStat, OwnerStat, TopicStat } from '@/lib/types';
import { formatInt } from '@/lib/utils';
import { formatDelta } from '@/components/charts/transforms';
import { deltaToneClass } from './delta-tone';
import { ChevronRightIcon, FilterIcon } from '@/components/ui/icons';

/** 聚合榜的单行数据（语言/主题/组织共用） */
interface AggregateRow {
  key: string;
  label: string;
  count: number;
  delta: number;
  stars?: number;
}

/** 聚合榜 props */
export interface AggregateTableProps {
  dimension: 'language' | 'topic' | 'owner';
  languages: LanguageStat[];
  topics: TopicStat[];
  owners: OwnerStat[];
  /** 点击行时把该聚合值写回筛选条件（owner 通过关键词匹配） */
  onFilter: (patch: { language?: string; topic?: string; keyword?: string }) => void;
}

/**
 * 语言 / 主题 / 组织聚合榜。
 *
 * 与仓库榜不同，聚合维度没有「仓库名」可点开详情，因此点击行的语义
 * 变成「下钻筛选」：语言 → language 参数，主题 → topic 参数，
 * 组织 → keyword 参数（后端 keyword 会匹配 fullName，能命中该组织下的仓库）。
 * 这样维度切换不是换汤不换药，而是真正对应 rankings spec 里定义的聚合榜。
 */
export function AggregateTable({
  dimension,
  languages,
  topics,
  owners,
  onFilter,
}: AggregateTableProps) {
  const rows: AggregateRow[] =
    dimension === 'language'
      ? languages.map((l) => ({
          key: l.language,
          label: l.language,
          count: l.count,
          delta: l.delta,
          stars: l.stars,
        }))
      : dimension === 'topic'
        ? topics.map((t) => ({
            key: t.topic,
            label: `#${t.topic}`,
            count: t.count,
            delta: t.delta,
          }))
        : owners.map((o) => ({
            key: o.owner,
            label: o.owner,
            count: o.count,
            delta: o.delta,
            stars: o.stars,
          }));

  const title = dimension === 'language' ? '语言' : dimension === 'topic' ? '主题' : '组织 / 作者';

  /** 行点击：转到对应的下钻筛选 */
  function drillDown(row: AggregateRow) {
    if (dimension === 'language') onFilter({ language: row.key });
    else if (dimension === 'topic') onFilter({ topic: row.key });
    else onFilter({ keyword: row.key });
  }

  return (
    <div className="glass-card overflow-hidden rounded-xl">
      <div className="flex items-center gap-2 border-b border-line px-5 py-3 text-xs text-muted">
        <FilterIcon className="size-4" />
        点击任意行可按该{title}下钻筛选仓库榜
      </div>

      {/* 桌面表格 */}
      <div className="thin-scrollbar hidden overflow-x-auto sm:block">
        <table className="w-full min-w-[640px] border-collapse text-[15px]">
          <thead>
            <tr className="border-b border-line text-left text-xs text-muted">
              <th className="w-14 px-5 py-3.5 font-medium">#</th>
              <th className="px-3 py-3.5 font-medium">{title}</th>
              <th className="w-28 px-3 py-3.5 text-right font-medium">仓库数</th>
              <th className="w-32 px-3 py-3.5 font-medium">增量</th>
              <th className="w-28 px-3 py-3.5 text-right font-medium">总 Star</th>
              <th className="w-12 px-4 py-3.5" />
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr
                key={row.key}
                onClick={() => drillDown(row)}
                className="cursor-pointer border-b border-line/60 last:border-0 transition hover:bg-accent-soft/40"
              >
                <td className="px-5 py-3.5 font-mono text-sm text-faint">{index + 1}</td>
                <td className="px-3 py-3.5 text-[15px] font-medium text-ink">{row.label}</td>
                <td className="px-3 py-3.5 text-right font-mono text-sm tabular-nums text-muted">
                  {formatInt(row.count)}
                </td>
                <td
                  className={`px-3 py-3.5 font-mono text-sm tabular-nums ${deltaToneClass(row.delta)}`}
                >
                  {formatDelta(row.delta)}
                </td>
                <td className="px-3 py-3.5 text-right font-mono text-sm tabular-nums text-ink">
                  {row.stars === undefined ? '—' : formatInt(row.stars)}
                </td>
                <td className="px-4 py-3.5 text-faint">
                  <ChevronRightIcon className="size-4" />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* 移动端卡片列表 */}
      <ul className="divide-y divide-line/60 sm:hidden">
        {rows.map((row, index) => (
          <li key={row.key}>
            <button
              type="button"
              onClick={() => drillDown(row)}
              className="focus-ring flex w-full items-center gap-3 px-4 py-4 text-left active:bg-accent-soft/40"
            >
              <span className="shrink-0 font-mono text-sm text-faint">{index + 1}</span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-[15px] font-medium text-ink">{row.label}</p>
                <p className="mt-1 text-[13px] text-muted">
                  {formatInt(row.count)} 个仓库 · 增量{' '}
                  <span className={`font-mono ${deltaToneClass(row.delta)}`}>
                    {formatDelta(row.delta)}
                  </span>
                  {row.stars !== undefined ? ` · ${formatInt(row.stars)} star` : ''}
                </p>
              </div>
              <ChevronRightIcon className="size-4 shrink-0 text-faint" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
