'use client';

import type { DeltaSource, RankedRepo } from '@/lib/types';
import { cn, formatInt } from '@/lib/utils';
import { formatDelta } from '@/components/charts/transforms';
import { ArrowDownIcon, ArrowUpIcon, ChevronRightIcon } from '@/components/ui/icons';

/** 榜单表格/卡片列表 props */
export interface RankingTableProps {
  items: RankedRepo[];
  /**
   * 是否展示「名次变化」列。
   * 仅当后端声明 `rankDeltaAvailable=true` 且为实时、无筛选、star-delta、非 all
   * 窗口时为 true；为 false 时整列不渲染，避免把「不适用」的 null 渲染成「新上榜」。
   */
  showRankDelta: boolean;
  onOpenDetail: (fullName: string) => void;
}

/** 增量来源对应的小徽标：官方 Trending 数据特别标出，数据不足用「—」代替 0 */
function DeltaBadge({ delta, source }: { delta: number | null; source: DeltaSource }) {
  if (source === 'insufficient' || delta === null) {
    return <span className="font-mono text-faint">—</span>;
  }
  const positive = delta > 0;
  const negative = delta < 0;
  return (
    <span className="inline-flex items-center gap-1">
      <span
        className={cn(
          'font-mono tabular-nums',
          positive && 'text-success',
          negative && 'text-danger',
        )}
      >
        {formatDelta(delta)}
      </span>
      {source === 'trending' ? (
        <span
          title="该增量来自 GitHub Trending 官方榜单，尚无足够的历史快照"
          className="rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent"
        >
          官方
        </span>
      ) : null}
    </span>
  );
}

/**
 * 排名变化徽标：`null` 表示上一周期不在榜（新上榜），正负用箭头 + 颜色。
 *
 * 仅在 `showRankDelta=true`（即后端声明 rankDelta 语义适用）时渲染；
 * 筛选/历史等不适用场景整列隐藏，不会走到这里把 null 误标成新上榜。
 */
function RankDeltaBadge({ value }: { value: number | null }) {
  if (value === null) {
    return <span className="text-xs text-faint">新上榜</span>;
  }
  if (value === 0) {
    return <span className="text-xs text-faint">持平</span>;
  }
  const up = value > 0;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-0.5 text-xs font-medium',
        up ? 'text-success' : 'text-danger',
      )}
    >
      {up ? <ArrowUpIcon className="size-3.5" /> : <ArrowDownIcon className="size-3.5" />}
      {Math.abs(value)}
    </span>
  );
}

/** 单元格通用的仓库身份展示：头像 + 全名 + 描述，表格与卡片共用 */
function RepoIdentity({ repo }: { repo: RankedRepo }) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      {/* eslint-disable-next-line @next/next/no-img-element -- 头像域名已在 next.config.ts 的 remotePatterns 放行，但该配置文件不可修改，这里退回原生 img 以免引入未声明域名的构建失败风险 */}
      <img
        src={repo.avatarUrl}
        alt=""
        width={32}
        height={32}
        className="size-8 shrink-0 rounded-full border border-line"
        loading="lazy"
      />
      <div className="min-w-0">
        <p className="truncate font-mono text-[15px] font-medium text-ink">{repo.fullName}</p>
        <p className="truncate text-[13px] text-muted">{repo.description ?? '暂无描述'}</p>
      </div>
    </div>
  );
}

/**
 * 榜单主体：桌面端表格，移动端（< sm）降级为卡片列表。
 *
 * 两种布局共用同一份数据与 DeltaBadge/RankDeltaBadge，避免口径不一致；
 * 用 CSS 显隐（hidden/sm:block 等）切换，而不是 JS 媒体查询判断，
 * 这样服务端渲染与客户端水合时的 DOM 结构一致，不会出现水合告警。
 */
export function RankingTable({ items, showRankDelta, onOpenDetail }: RankingTableProps) {
  return (
    <div className="glass-card overflow-hidden rounded-xl">
      {/* 桌面表格 */}
      <div className="thin-scrollbar hidden overflow-x-auto sm:block">
        <table className="w-full min-w-[720px] border-collapse text-[15px]">
          <thead>
            <tr className="border-b border-line text-left text-xs text-muted">
              <th className="w-14 px-5 py-3.5 font-medium">#</th>
              <th className="px-3 py-3.5 font-medium">仓库</th>
              <th className="w-32 px-3 py-3.5 font-medium">语言</th>
              <th className="w-36 px-3 py-3.5 font-medium">增量</th>
              <th className="w-28 px-3 py-3.5 text-right font-medium">Star</th>
              {showRankDelta ? (
                <th className="w-24 px-3 py-3.5 font-medium">名次变化</th>
              ) : null}
              <th className="w-12 px-4 py-3.5" />
            </tr>
          </thead>
          <tbody>
            {items.map((repo, index) => (
              <tr
                key={repo.fullName}
                onClick={() => onOpenDetail(repo.fullName)}
                className="cursor-pointer border-b border-line/60 last:border-0 transition hover:bg-accent-soft/40"
              >
                <td className="px-5 py-3.5 font-mono text-sm text-faint">{index + 1}</td>
                <td className="max-w-0 px-3 py-3.5">
                  <RepoIdentity repo={repo} />
                </td>
                <td className="px-3 py-3.5 text-sm text-muted">{repo.language ?? '—'}</td>
                <td className="px-3 py-3.5 text-sm">
                  <DeltaBadge delta={repo.delta} source={repo.deltaSource} />
                </td>
                <td className="px-3 py-3.5 text-right font-mono text-sm tabular-nums text-ink">
                  {formatInt(repo.stars)}
                </td>
                {showRankDelta ? (
                  <td className="px-3 py-3.5">
                    <RankDeltaBadge value={repo.rankDelta} />
                  </td>
                ) : null}
                <td className="px-4 py-3.5 text-faint">
                  <ChevronRightIcon className="size-4" />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* 移动端卡片列表：避免表格横向溢出 */}
      <ul className="divide-y divide-line/60 sm:hidden">
        {items.map((repo, index) => (
          <li key={repo.fullName}>
            <button
              type="button"
              onClick={() => onOpenDetail(repo.fullName)}
              className="focus-ring flex w-full items-start gap-3 px-4 py-4 text-left transition active:bg-accent-soft/40"
            >
              <span className="mt-1 shrink-0 font-mono text-sm text-faint">{index + 1}</span>
              <div className="min-w-0 flex-1">
                <RepoIdentity repo={repo} />
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                  <span className="text-muted">{repo.language ?? '未标注语言'}</span>
                  <DeltaBadge delta={repo.delta} source={repo.deltaSource} />
                  <span className="font-mono text-ink">★ {formatInt(repo.stars)}</span>
                  {showRankDelta ? <RankDeltaBadge value={repo.rankDelta} /> : null}
                </div>
              </div>
              <ChevronRightIcon className="mt-1 size-4 shrink-0 text-faint" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
