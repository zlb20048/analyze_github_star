'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import type {
  RankedRepo,
  RankingDimension,
  SnapshotPoint,
  TimeWindow,
} from '@/lib/types';
import { DIMENSIONS, WINDOWS, formatInt, formatRelativeTime, isTimeWindow } from '@/lib/utils';
import { Toolbar } from './Toolbar';
import { KpiCards } from './KpiCards';
import { FilterBar, hasActiveFilters, type FilterState } from './FilterBar';
import { ChartsGrid } from './ChartsGrid';
import { RankingTable } from './RankingTable';
import { AggregateTable } from './AggregateTable';
import { RepoDrawer } from './RepoDrawer';
import { EmptyState, ErrorState, SkeletonBoard } from './States';
import { ToastStack, type ToastMessage } from './Toast';
import type { RankingsResponse, RepoDetailResponse, SnapshotResponse } from './types';
import { HistoryIcon, AlertIcon } from '@/components/ui/icons';

/** localStorage 中记录「今日是否已自动触发过快照」的 key 前缀 */
const AUTO_SNAPSHOT_STORAGE_KEY = 'github-pulse:last-auto-snapshot-date';

/** 把 TimeWindow / RankingDimension 做运行时校验，避免非法 URL 参数直接打到后端触发 400 */
function parseWindowParam(value: string | null): TimeWindow {
  return isTimeWindow(value) ? value : 'weekly';
}
function parseDimensionParam(value: string | null): RankingDimension {
  return value && (DIMENSIONS as readonly string[]).includes(value)
    ? (value as RankingDimension)
    : 'star-delta';
}

/**
 * 从接口返回的语言聚合中提取真实语言。
 * 排除聚合层用于兜底的「其他」伪语言：它不是任何仓库的真实 language 值，
 * 作为筛选条件传回后端会命中 0 条，属于典型的「看起来能选、选了就空」的坑。
 */
function extractLanguages(languages: Array<{ language: string }>): string[] {
  return languages.map((l) => l.language).filter((l) => l !== '其他');
}

/**
 * 判断上游数据源是否整体不可用。
 *
 * 契约说明：后端正在给 /api/rankings 增加 `degraded` 字段（布尔）。
 * - 若响应对象带有该字段，以它为准；
 * - 旧服务端没有该字段时，退回旧的 sources 组合判断；
 * - 兼容判断必须同时满足「两个上游都失败」且「没有任何条目」，
 *   否则正常的空窗口（例如该窗口确实没有新建仓库）会被误报成故障。
 * sources 本身在部分失败响应里可能缺省，因此全程使用可选链。
 */
function isUpstreamUnavailable(body: RankingsResponse): boolean {
  if (typeof body.degraded === 'boolean') return body.degraded;
  const sources = body.sources;
  return (
    sources?.trending === false &&
    sources?.search === false &&
    body.items.length === 0
  );
}

/**
 * 仪表盘主视图（客户端组件）。
 *
 * 职责：把 URL 查询参数解析为筛选/排序状态，驱动榜单请求，并协调工具栏、
 * KPI、图表、表格、详情抽屉与 Toast 之间的交互。之所以单独拆出这个组件
 * 而不是直接写在 app/page.tsx 里，是因为 useSearchParams 要求外层包一层
 * <Suspense>，服务端的 page.tsx 负责这层边界，本组件只管交互逻辑。
 */
export function DashboardView() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const timeWindow = parseWindowParam(searchParams.get('window'));
  const dimension = parseDimensionParam(searchParams.get('dimension'));
  const filters: FilterState = {
    language: searchParams.get('language') ?? '',
    topic: searchParams.get('topic') ?? '',
    keyword: searchParams.get('keyword') ?? '',
  };

  /**
   * 最新 URL 参数的本地镜像。
   *
   * 为什么不能直接用渲染期捕获的 searchParams 重建 URL（P1-8）：
   * 防抖回调在 400ms 后才执行，闭包里的 searchParams 是调度那一刻的旧快照；
   * 期间用户若点了「本月」或切换维度，旧快照重建出的 URL 会把这些改动回滚。
   * 因此每次提交都在这个 ref 上做增量修改，并同步写回 ref 本身，
   * 保证「同一 tick 内连续多次提交」也能看到彼此的改动。
   */
  const paramsRef = useRef(new URLSearchParams(searchParams.toString()));
  /**
   * 记录本组件自己写过的查询串。
   * useSearchParams 会依次回显每次导航（可能包含中间态），不能拿回显直接覆盖 paramsRef；
   * 只有「不是自己写入的 URL」（浏览器前进/后退等外部导航）才采纳为最新基准。
   * 由于筛选更新一律用 replace，不会产生可回退的中间历史项，这个集合不会无限增长。
   */
  const writtenQueriesRef = useRef<Set<string>>(new Set());

  // 外部导航（前进/后退）时，地址栏才是唯一可信来源，此时同步镜像并清空自写记录
  useEffect(() => {
    const current = searchParams.toString();
    if (writtenQueriesRef.current.has(current)) return;
    paramsRef.current = new URLSearchParams(current);
    writtenQueriesRef.current.clear();
  }, [searchParams]);

  /**
   * 统一的 URL 参数写入器。
   * 用 router.replace + scroll:false 而不是 push：筛选/窗口/维度切换属于
   * 「调整当前视图」而非「导航到新页面」，用 replace 避免浏览器历史被
   * 大量中间态塞满；scroll:false 防止 Next 在参数变化时把页面滚回顶部，
   * 这是「切换筛选不丢失滚动位置」要求的一部分。
   *
   * 合并语义：只修改 patch 中出现的 key，其余参数沿用 paramsRef 的最新值，
   * 从而避免迟到的防抖提交把窗口/维度/语言等「别人的」改动覆盖掉。
   */
  const updateParams = useCallback(
    (patch: Record<string, string | undefined>) => {
      const before = paramsRef.current.toString();
      const next = new URLSearchParams(before);
      for (const [key, value] of Object.entries(patch)) {
        if (value) next.set(key, value);
        else next.delete(key);
      }
      const query = next.toString();
      // 参数没有变化时跳过导航，避免同值重复提交引发无意义的请求
      if (query === before) return;
      paramsRef.current = next;
      writtenQueriesRef.current.add(query);
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    },
    [router, pathname],
  );

  // ---------------------------------------------------------------------
  // 榜单数据请求
  // ---------------------------------------------------------------------
  const [data, setData] = useState<RankingsResponse | null>(null);
  const [status, setStatus] = useState<'loading' | 'success' | 'error'>('loading');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  /** 上次成功的时间点，用于错误态里告知用户「当前看到的是哪次的数据」 */
  const [lastSuccessAt, setLastSuccessAt] = useState<string | null>(null);
  /** 每次手动点刷新就自增一次，作为 effect 依赖强制重新请求（而不改变任何筛选条件） */
  const [reloadToken, setReloadToken] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  /**
   * 语言下拉候选目录（不受 language 筛选影响，P2-10）。
   * 主请求返回的 languages 是对「已筛选结果」的聚合：选中 Go 之后只剩下 Go，
   * 用户无法直接切到别的语言。因此这里单独维护一份未按 language 收窄的候选集。
   */
  const [languageCatalog, setLanguageCatalog] = useState<string[]>([]);
  /** 按窗口缓存候选目录：语言聚合只与时间窗口有关，窗口没变就不重复请求 */
  const languageCatalogCache = useRef<Map<TimeWindow, string[]>>(new Map());
  /** 正在请求中的窗口：防止快速切换窗口时同一窗口并发拉取候选集（请求风暴） */
  const languageCatalogPending = useRef<Set<TimeWindow>>(new Set());

  const queryKey = useMemo(
    () =>
      new URLSearchParams({
        window: timeWindow,
        dimension,
        ...(filters.language ? { language: filters.language } : {}),
        ...(filters.topic ? { topic: filters.topic } : {}),
        ...(filters.keyword ? { keyword: filters.keyword } : {}),
      }).toString(),
    [timeWindow, dimension, filters.language, filters.topic, filters.keyword],
  );

  useEffect(() => {
    const controller = new AbortController();
    // 首次加载展示整页骨架屏；后续切参数/手动刷新只在工具栏显示旋转态，
    // 不把已经渲染好的榜单/图表卸载掉，避免用户切个语言筛选就看到整屏闪烁。
    if (!data) setStatus('loading');
    setRefreshing(true);

    fetch(`/api/rankings?${queryKey}`, { signal: controller.signal })
      .then(async (res) => {
        const body = await res.json();
        if (!res.ok) throw new Error(body?.error ?? `请求失败（${res.status}）`);
        return body as RankingsResponse;
      })
      .then((body) => {
        setData(body);
        setStatus('success');
        setErrorMessage(null);
        setLastSuccessAt(new Date().toISOString());
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setStatus('error');
        setErrorMessage(error instanceof Error ? error.message : '未知错误');
      })
      .finally(() => {
        if (!controller.signal.aborted) setRefreshing(false);
      });

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- queryKey 已归纳全部筛选依赖，reloadToken 仅用于触发
  }, [queryKey, reloadToken]);

  // ---------------------------------------------------------------------
  // 语言候选目录：保证选中一种语言后仍能切换到其他语言（P2-10）
  // ---------------------------------------------------------------------
  // 无 language 筛选时，主请求本身就是「未按语言收窄」的数据，顺手把目录缓存下来；
  // 之后用户选中某种语言，下拉仍能使用这份完整候选集。
  useEffect(() => {
    if (status !== 'success' || !data || filters.language) return;
    // 上游不可用时 languages 为空，不能用空目录覆盖已有缓存
    if (isUpstreamUnavailable(data)) return;
    const list = extractLanguages(data.languages);
    if (list.length === 0) return;
    languageCatalogCache.current.set(data.window, list);
    // 刷新期间 data 可能仍属于上一个窗口；只有窗口一致时才更新当前展示的选项
    if (data.window === timeWindow) setLanguageCatalog(list);
  }, [status, data, filters.language, timeWindow]);

  // 深链直接带 language（或刷新后仍带筛选）时，从未拿到过未筛选的响应，
  // 需要补一次「不带 language」的轻量请求。缓存按窗口维度去重，
  // 同一窗口的目录只请求一次；topic/keyword 故意不带，确保目录足够宽。
  useEffect(() => {
    if (!filters.language) return;
    const cached = languageCatalogCache.current.get(timeWindow);
    if (cached) {
      setLanguageCatalog(cached);
      return;
    }
    if (languageCatalogPending.current.has(timeWindow)) return;
    languageCatalogPending.current.add(timeWindow);

    const controller = new AbortController();
    fetch(`/api/rankings?window=${timeWindow}`, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as RankingsResponse;
      })
      .then((body) => {
        if (!body || isUpstreamUnavailable(body)) return;
        const list = extractLanguages(body.languages);
        if (list.length === 0) return;
        languageCatalogCache.current.set(body.window, list);
        setLanguageCatalog(list);
      })
      .catch(() => {
        // 拿不到候选集时下拉退化为「当前语言 + 全部语言」，不影响主流程
      })
      .finally(() => {
        languageCatalogPending.current.delete(timeWindow);
      });

    return () => {
      controller.abort();
      // 依赖变化（如切换窗口）时立刻释放占位，新的 effect 才能发起新窗口的请求
      languageCatalogPending.current.delete(timeWindow);
    };
  }, [filters.language, timeWindow]);

  // ---------------------------------------------------------------------
  // 惰性快照：挂载后若今天还没写过快照，静默触发一次
  // ---------------------------------------------------------------------
  const autoSnapshotTriggered = useRef(false);
  useEffect(() => {
    if (status !== 'success' || !data || autoSnapshotTriggered.current) return;
    autoSnapshotTriggered.current = true;

    const today = new Date().toISOString().slice(0, 10);
    const lastAuto = window.localStorage.getItem(AUTO_SNAPSHOT_STORAGE_KEY);
    // 两种情况都需要补一次快照：数据库里压根没有快照记录，或者今天还没写过；
    // 用 localStorage 记录日期是为了避免每次刷新页面都重新 POST 一次，
    // 静默快照只是「尽量把历史数据攒起来」，不需要每次挂载都打一次后端。
    const needSnapshot = data.sources?.snapshots === 0 || lastAuto !== today;
    if (!needSnapshot) return;

    fetch('/api/snapshot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as SnapshotResponse | null;
        // 后端在上游不可用时可能返回 503 + {ok:false}：HTTP 状态与业务标记都要检查。
        // 失败时不能写「今日已完成」标记，否则今天后续刷新都不会再补快照；
        // 不写标记意味着下次挂载会静默重试一次。
        if (!res.ok || body?.ok !== true) return;
        // 即使 HTTP 200，两个上游都失败也说明快照内容不可信，同样视为失败
        if (body.sources && body.sources.trending === false && body.sources.search === false) {
          return;
        }
        window.localStorage.setItem(AUTO_SNAPSHOT_STORAGE_KEY, today);
      })
      .catch(() => {
        // 静默失败：惰性快照是锦上添花的后台任务，不打扰用户，下次挂载会再试一次
      });
  }, [status, data]);

  // ---------------------------------------------------------------------
  // Toast
  // ---------------------------------------------------------------------
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const toastIdRef = useRef(0);
  const pushToast = useCallback((tone: ToastMessage['tone'], text: string) => {
    const id = ++toastIdRef.current;
    setToasts((prev) => [...prev, { id, tone, text }]);
  }, []);
  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // ---------------------------------------------------------------------
  // 手动快照
  // ---------------------------------------------------------------------
  const [snapshotting, setSnapshotting] = useState(false);
  const handleSnapshot = useCallback(async () => {
    setSnapshotting(true);
    try {
      const res = await fetch('/api/snapshot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ window: timeWindow }),
      });
      const body = (await res.json().catch(() => null)) as SnapshotResponse | null;
      // 503 + {ok:false} 等失败响应必须同时看 HTTP 状态与业务标记；
      // 只有真正成功才提示完成并刷新榜单。
      if (!res.ok || body?.ok !== true) {
        throw new Error(body?.error ?? `快照失败（${res.status}）`);
      }
      pushToast(
        'success',
        `快照完成：写入 ${body.repos ?? 0} 个仓库、${body.snapshots ?? 0} 条记录`,
      );
      setReloadToken((t) => t + 1);
    } catch (error) {
      pushToast('error', error instanceof Error ? error.message : '快照失败');
    } finally {
      setSnapshotting(false);
    }
  }, [timeWindow, pushToast]);

  // ---------------------------------------------------------------------
  // 详情抽屉
  // ---------------------------------------------------------------------
  const [drawer, setDrawer] = useState<{
    open: boolean;
    fullName: string | null;
    loading: boolean;
    error: string | null;
    detail: RepoDetailResponse | null;
  }>({ open: false, fullName: null, loading: false, error: null, detail: null });

  const openDetail = useCallback(
    (fullName: string) => {
      setDrawer({ open: true, fullName, loading: true, error: null, detail: null });
      fetch(`/api/repos/${fullName}?window=${timeWindow}`)
        .then(async (res) => {
          const body = await res.json();
          if (!res.ok) throw new Error(body?.error ?? `加载详情失败（${res.status}）`);
          return body as RepoDetailResponse;
        })
        .then((detail) => {
          setDrawer((prev) =>
            prev.fullName === fullName ? { ...prev, loading: false, detail, error: null } : prev,
          );
        })
        .catch((error: unknown) => {
          setDrawer((prev) =>
            prev.fullName === fullName
              ? {
                  ...prev,
                  loading: false,
                  error: error instanceof Error ? error.message : '加载详情失败',
                }
              : prev,
          );
        });
    },
    [timeWindow],
  );

  const closeDrawer = useCallback(() => {
    // 只关闭抽屉本身的本地状态，完全不触碰 URL，保证筛选条件与表格滚动位置不受影响
    setDrawer((prev) => ({ ...prev, open: false }));
  }, []);

  const retryDetail = useCallback(() => {
    if (drawer.fullName) openDetail(drawer.fullName);
  }, [drawer.fullName, openDetail]);

  // ---------------------------------------------------------------------
  // 图表区「历史趋势」默认展示当前榜首仓库的历史曲线
  // ---------------------------------------------------------------------
  const topRepoFullName = data?.items[0]?.fullName ?? null;
  const [trendPoints, setTrendPoints] = useState<SnapshotPoint[]>([]);
  useEffect(() => {
    if (!topRepoFullName) {
      setTrendPoints([]);
      return;
    }
    const controller = new AbortController();
    fetch(`/api/history?fullName=${encodeURIComponent(topRepoFullName)}`, {
      signal: controller.signal,
    })
      .then((res) => res.json())
      .then((body: { points?: SnapshotPoint[] }) => setTrendPoints(body.points ?? []))
      .catch(() => {
        if (!controller.signal.aborted) setTrendPoints([]);
      });
    return () => controller.abort();
  }, [topRepoFullName]);

  // ---------------------------------------------------------------------
  // 筛选条件变更处理
  // ---------------------------------------------------------------------
  const handleFilterChange = useCallback(
    (patch: Partial<FilterState>) => {
      // 只提交本次变化的字段：防抖字段各自触发、互不吞并，
      // 也不会用过期闭包把用户同期改过的语言/窗口覆盖掉（P1-7 / P1-8）。
      // 空串交给 updateParams 处理为「删除该参数」。
      updateParams(patch);
    },
    [updateParams],
  );

  const handleClearFilters = useCallback(() => {
    // 规格要求「清除筛选」恢复到 weekly：weekly 本身是解析函数的默认值，
    // 这里直接删除 window 参数（而不是显式写 window=weekly），
    // 这样 URL 退回最简形态，和用户从未筛选过时的地址完全一致，
    // 便于分享/收藏出干净的默认链接。
    updateParams({
      window: undefined,
      language: undefined,
      topic: undefined,
      keyword: undefined,
    });
  }, [updateParams]);

  const languageOptions = useMemo(() => {
    // 目录来自「未按 language 收窄」的响应；若当前选中值不在目录中
    // （请求失败或聚合未覆盖），也要并入选项，避免受控下拉显示空白。
    if (filters.language && !languageCatalog.includes(filters.language)) {
      return [filters.language, ...languageCatalog];
    }
    return languageCatalog;
  }, [languageCatalog, filters.language]);

  /**
   * 聚合榜行点击：清空其他筛选后只保留本次下钻条件，避免多条件 AND 出空结果；
   * 同时把 dimension 切回 star-delta（仓库明细榜），否则下钻后仍停留在聚合视图，
   * 用户点了「某语言」却看不到该语言下的具体仓库列表。
   */
  const handleAggregateFilter = useCallback(
    (patch: { language?: string; topic?: string; keyword?: string }) => {
      updateParams({
        dimension: undefined,
        language: undefined,
        topic: undefined,
        keyword: undefined,
        ...patch,
      });
    },
    [updateParams],
  );

  const showRankDelta = dimension === 'star-delta' && timeWindow !== 'all';

  /**
   * 「全部时间」+ 「新星仓库」是一对没有意义的组合：
   * 全部窗口没有「新建」语义（服务端按契约返回空的 newRepos），
   * 选到一起时榜单永远为空，空态还会误导用户「换一个更长的时间窗口」——已经是最长。
   * 所以谁后选谁赢：后选的维度/窗口把另一个自动纠正到最近的合法值，并给一条 info 提示。
   */
  const handleWindowChange = (nextWindow: TimeWindow) => {
    if (nextWindow === 'all' && dimension === 'new-repos') {
      updateParams({ window: 'all', dimension: undefined });
      pushToast('info', '「全部时间」不区分新建仓库，已切换回 Star 增量榜');
      return;
    }
    updateParams({ window: nextWindow === 'weekly' ? undefined : nextWindow });
  };

  const handleDimensionChange = (nextDimension: RankingDimension) => {
    if (nextDimension === 'new-repos' && timeWindow === 'all') {
      updateParams({ dimension: 'new-repos', window: 'monthly' });
      pushToast('info', '「全部时间」不区分新建仓库，已切到本月');
      return;
    }
    updateParams({ dimension: nextDimension === 'star-delta' ? undefined : nextDimension });
  };
  const activeFilters = hasActiveFilters(filters);

  // 所有维度的 data.items 都已由后端按 limit 截断；new-repos 维度的 items
  // 本身就是「按窗口创建时间筛出的新仓库榜」，直接使用即可。
  // 之前这里对 new-repos 渲染 data.newRepos 全量，绕过了 limit（P2-9）。
  const tableItems: RankedRepo[] = data ? data.items : [];

  /** 当前维度的表格实际渲染行数，用于让标题里的计数与页面内容一致 */
  const renderedRowCount = !data
    ? 0
    : dimension === 'language'
      ? data.languages.length
      : dimension === 'topic'
        ? data.topics.length
        : dimension === 'owner'
          ? data.owners.length
          : tableItems.length;
  /** 聚合维度（语言/主题/组织）的表格每行是一组聚合结果，而非一个仓库 */
  const isAggregateView =
    dimension === 'language' || dimension === 'topic' || dimension === 'owner';

  /** 上游整体不可用：用于切换为空态还是错误态，以及工具栏徽标（degraded 契约） */
  const upstreamUnavailable = data ? isUpstreamUnavailable(data) : false;

  const coverageInsufficient =
    !!data && timeWindow !== 'all' && data.coverageDays < WINDOWS[timeWindow].days;

  return (
    <div className="mx-auto flex max-w-[1440px] flex-col gap-5 px-4 py-5 sm:px-6 sm:py-6">
      <Toolbar
        window={timeWindow}
        dimension={dimension}
        updatedAt={data?.updatedAt}
        stale={data?.stale ?? false}
        loading={status === 'loading' || refreshing}
        snapshotting={snapshotting}
        upstreamDown={upstreamUnavailable}
        onWindowChange={handleWindowChange}
        onDimensionChange={handleDimensionChange}
        onRefresh={() => setReloadToken((t) => t + 1)}
        onSnapshot={handleSnapshot}
      />

      {coverageInsufficient && data ? (
        <div className="glass-card flex items-start gap-2.5 rounded-xl px-5 py-3.5 text-[13px] leading-relaxed text-muted">
          <HistoryIcon className="mt-0.5 size-4 shrink-0 text-accent-2" />
          <p>
            历史数据积累中（已覆盖 {data.coverageDays} 天），增量暂以 Trending 官方数据为准；
            快照积累满 {WINDOWS[timeWindow].days} 天后将自动切换为精确的快照差值。
          </p>
        </div>
      ) : null}

      {status === 'loading' && !data ? (
        <SkeletonBoard />
      ) : status === 'error' && !data ? (
        <ErrorState
          message={errorMessage ?? '未知错误'}
          lastSuccessAt={lastSuccessAt}
          onRetry={() => setReloadToken((t) => t + 1)}
        />
      ) : data ? (
        <>
          {/* 有旧数据时刷新失败：保留页面可用，只加一条不阻塞操作的提示 */}
          {status === 'error' ? (
            <div className="glass-card flex flex-wrap items-center gap-2.5 rounded-xl border-danger/30 px-5 py-3.5 text-[13px] text-danger">
              <AlertIcon className="size-4 shrink-0" />
              <span>
                刷新失败：{errorMessage ?? '未知错误'}
                {lastSuccessAt ? `，正在展示 ${formatRelativeTime(lastSuccessAt)}成功获取的数据` : ''}
              </span>
              <button
                type="button"
                onClick={() => setReloadToken((t) => t + 1)}
                className="focus-ring ml-auto rounded-lg border border-danger/30 px-2.5 py-1 font-medium text-danger hover:bg-danger/10"
              >
                重试
              </button>
            </div>
          ) : null}

          <KpiCards
            totals={data.totals}
            coverageDays={data.coverageDays}
            loading={false}
            window={timeWindow}
          />

          <FilterBar
            value={filters}
            languageOptions={languageOptions}
            onChange={handleFilterChange}
            onClear={handleClearFilters}
          />

          {data.totals.repos === 0 ? (
            upstreamUnavailable ? (
              // 两条上游都不可用导致的「无数据」，不能和「筛选过严/窗口确实没数据」混为一谈：
              // 前者是服务侧故障，需要给用户明确的重试入口，而不是引导去调整筛选条件。
              <ErrorState
                title="上游暂时不可用"
                message="GitHub Trending 与 Search 暂时都无法访问，数据可能延迟或缺失，请稍后重试。"
                lastSuccessAt={lastSuccessAt}
                onRetry={() => setReloadToken((t) => t + 1)}
              />
            ) : (
              <EmptyState
                title="无匹配数据"
                description={
                  activeFilters
                    ? '当前筛选条件下没有命中的仓库，试试放宽语言、主题或关键词。'
                    : '该窗口暂时没有可展示的仓库数据，可尝试切换时间窗口。'
                }
                actionLabel={activeFilters ? '清除筛选' : undefined}
                onAction={activeFilters ? handleClearFilters : undefined}
              />
            )
          ) : (
            <>
              <ChartsGrid
                data={{ ...data, items: tableItems.length > 0 ? tableItems : data.items }}
                trendPoints={trendPoints}
                trendRepoName={topRepoFullName}
                onOpenDetail={openDetail}
              />

              <section className="space-y-2.5">
                <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 px-1">
                  <h2 className="text-lg font-semibold text-ink">
                    {dimension === 'language'
                      ? '语言聚合榜'
                      : dimension === 'topic'
                        ? '主题聚合榜'
                        : dimension === 'owner'
                          ? '组织 / 作者聚合榜'
                          : data.windowLabel}
                  </h2>
                  <span className="text-[13px] text-faint">
                    {data.windowLabel} · 筛选后共 {formatInt(data.total)} 个仓库，展示前{' '}
                    {renderedRowCount}
                    {dimension === 'new-repos' && data.newRepos.length === 0
                      ? ' · 该窗口内没有新建仓库'
                      : ''}
                  </span>
                </div>

                {isAggregateView ? (
                  <AggregateTable
                    dimension={dimension}
                    languages={data.languages}
                    topics={data.topics}
                    owners={data.owners}
                    onFilter={handleAggregateFilter}
                  />
                ) : tableItems.length === 0 ? (
                  <EmptyState
                    title={
                      dimension === 'new-repos' && timeWindow === 'all'
                        ? '「全部时间」不区分新建仓库'
                        : '该窗口暂无新星仓库'
                    }
                    description={
                      dimension === 'new-repos' && timeWindow === 'all'
                        ? '请选择今日 / 本周 / 本月，或清除筛选后再看看。'
                        : '换一个更长的时间窗口，或清除筛选后再看看。'
                    }
                    actionLabel="切换到本月"
                    onAction={() => updateParams({ window: 'monthly' })}
                  />
                ) : (
                  <RankingTable
                    items={tableItems}
                    showRankDelta={showRankDelta}
                    onOpenDetail={openDetail}
                  />
                )}
              </section>
            </>
          )}
        </>
      ) : null}

      <RepoDrawer
        open={drawer.open}
        loading={drawer.loading}
        error={drawer.error}
        repo={drawer.detail?.repo ?? null}
        delta={drawer.detail?.delta ?? null}
        deltaSource={drawer.detail?.deltaSource ?? null}
        history={drawer.detail?.history ?? []}
        onClose={closeDrawer}
        onRetry={retryDetail}
      />

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
