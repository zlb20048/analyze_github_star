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
import { shouldShowRankDelta } from './rank-column';
import { buildLanguageCatalogKey, buildLanguageCatalogSearch } from './language-catalog';
import {
  isHistoricalAllUnsupportedError,
  isWindowSupportedForHistorical,
  resolveWindowForView,
} from './historical-window';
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

/** 历史快照日期的轻量格式：只接受 `YYYY-MM-DD` */
const SNAPSHOT_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 解析 URL 中的历史日期。
 *
 * 这里做「轻量校验」而不是直接透传：非法值一旦发给后端就是 400，
 * 用户会看到一个本可以避免的错误页。校验包含三层——
 * 1. 形状必须是 `YYYY-MM-DD`；
 * 2. 必须是日历上真实存在的日期（`Date.parse` 会把 2026-02-31 进位到 3 月，
 *    用回写比对即可识别）；
 * 3. 不能是未来日期（后端对未来日期返回 400，且未来不可能有快照）。
 * 任一层不通过都当作「未指定」，页面回到实时视图。
 */
function parseDateParam(value: string | null): string | null {
  if (!value || !SNAPSHOT_DATE_PATTERN.test(value)) return null;
  const timestamp = Date.parse(`${value}T00:00:00Z`);
  if (Number.isNaN(timestamp)) return null;
  if (new Date(timestamp).toISOString().slice(0, 10) !== value) return null;
  // ISO 日期字符串的字典序与时间先后一致，可直接比较
  if (value > new Date().toISOString().slice(0, 10)) return null;
  return value;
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

  const requestedWindow = parseWindowParam(searchParams.get('window'));
  const dimension = parseDimensionParam(searchParams.get('dimension'));
  /** 历史快照日期；非法/未来日期已在上游解析时归零为 null */
  const date = parseDateParam(searchParams.get('date'));
  /**
   * 历史快照不支持 all：深链带 `date+window=all` 时解析为 weekly 作为实际请求窗口，
   * 保证后续 queryKey / 渲染都不发送必然 400 的组合；实时视图的 all 保持原样。
   */
  const windowResolution = resolveWindowForView({
    requestedWindow,
    isHistorical: Boolean(date),
  });
  const timeWindow = windowResolution.window;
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
  // Toast
  // ---------------------------------------------------------------------
  // 定义在数据请求之前：404「该日期没有快照」需要在请求的 catch 里
  // 直接提示用户并清理 URL，若把 Toast 声明在其后，effect 闭包会引用到
  // 尚未初始化的绑定（TDZ），也很难参与依赖数组。
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const toastIdRef = useRef(0);
  const pushToast = useCallback((tone: ToastMessage['tone'], text: string) => {
    const id = ++toastIdRef.current;
    setToasts((prev) => [...prev, { id, tone, text }]);
  }, []);
  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  /**
   * 深链 `date=...&window=all` 自动纠正：提示用户并清理 URL 中不受支持的 window=all。
   * 用 ref 记录已提示过的「日期:all」组合，避免 React 重渲染或严格模式下重复弹 toast；
   * 当 URL 不再处于纠正态时重置，确保用户再次通过外部导航打开同类深链仍能得到提示。
   */
  const correctedHistoricalAllRef = useRef<string | null>(null);
  useEffect(() => {
    if (!windowResolution.correctedFromHistoricalAll || !date) {
      correctedHistoricalAllRef.current = null;
      return;
    }
    const key = `${date}:all`;
    if (correctedHistoricalAllRef.current === key) return;
    correctedHistoricalAllRef.current = key;
    pushToast('info', '历史快照不支持「全部时间」，已切换到「本周」视图');
    // weekly 是默认窗口，移除参数后 URL 更干净，也避免刷新后重复触发纠正
    updateParams({ window: undefined });
  }, [
    windowResolution.correctedFromHistoricalAll,
    date,
    pushToast,
    updateParams,
  ]);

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
   * 快照写入是否已被服务端的令牌保护拒绝（401）。
   *
   * 生产环境配置 `SNAPSHOT_TOKEN` 后，浏览器发起的同源请求不可能携带该密钥，
   * 页面按钮必然被拒。此时不应把「未授权：缺少或错误的快照令牌」这种开发者文案
   * 抛给普通用户，也不能让用户反复点击一个注定失败的按钮：
   * 记住这次结果，禁用按钮并解释「由每日定时任务自动采集」。
   *
   * 声明位置必须在自动快照 effect 之前——该 effect 的依赖数组在渲染期求值，
   * 若状态声明在其后，会触发 const 的 TDZ 错误。
   */
  const [snapshotBlocked, setSnapshotBlocked] = useState(false);

  /**
   * 是否处于历史快照视图。
   *
   * 两个来源取「或」而不是只信接口字段：
   * - URL 已带合法 `date` 时，用户意图已经很明确，新响应到达前也要立即
   *   禁用快照、显示历史徽标（按钮/提示不能等一次网络往返才变化）；
   * - 后端 `historical` 为 true 时同样成立（后端字段优先体现在「历史日期
   *   以 snapshotDate 为准」）。
   */
  const isHistorical = Boolean(date || data?.historical);
  /** 展示用的历史日期：优先采用服务端回显的快照日期 */
  const historicalDate = data?.snapshotDate ?? date;

  /**
   * 可选的快照日期列表（降序，最多 90 个，由 `/api/snapshot-dates` 提供）。
   * 接口失败时静默保留空数组——历史入口是增强功能，不能因为拿不到日期
   * 就让主榜单进入错误态或弹 toast 打扰用户。
   */
  const [availableDates, setAvailableDates] = useState<string[]>([]);
  const loadSnapshotDates = useCallback(async (signal: AbortSignal) => {
    try {
      const res = await fetch('/api/snapshot-dates', { signal });
      if (!res.ok) return;
      const body = (await res.json()) as { dates?: unknown };
      if (signal.aborted) return;
      const dates = Array.isArray(body?.dates)
        ? body.dates.filter((item): item is string => typeof item === 'string')
        : [];
      setAvailableDates(dates);
    } catch {
      // 静默失败：保持空列表，历史入口整体不渲染
    }
  }, []);

  // 挂载即请求一次，让深链（URL 已带 date）也能立即显示当前可选范围
  useEffect(() => {
    const controller = new AbortController();
    void loadSnapshotDates(controller.signal);
    return () => controller.abort();
  }, [loadSnapshotDates]);

  // 首次榜单成功后再补一次：页面挂载时的惰性快照可能刚刚写入今天的快照，
  // 若只在挂载时取列表，新日期要等下次刷新才出现。只补一次，避免每次请求都打。
  const datesRefreshedAfterSuccess = useRef(false);
  useEffect(() => {
    if (status !== 'success' || datesRefreshedAfterSuccess.current) return;
    datesRefreshedAfterSuccess.current = true;
    const controller = new AbortController();
    void loadSnapshotDates(controller.signal);
    return () => controller.abort();
  }, [status, loadSnapshotDates]);

  /**
   * 语言下拉候选目录（不受 language 筛选影响，P2-10）。
   * 主请求返回的 languages 是对「已筛选结果」的聚合：选中 Go 之后只剩下 Go，
   * 用户无法直接切到别的语言。因此这里单独维护一份未按 language 收窄的候选集。
   */
  const [languageCatalog, setLanguageCatalog] = useState<string[]>([]);
  /**
   * 按上下文缓存候选目录（P2-12）：key 至少包含 window 与 date，并包含
   * topic/keyword 筛选上下文，避免历史日期或筛选切换时复用另一上下文的语言列表。
   */
  const languageCatalogCache = useRef<Map<string, string[]>>(new Map());
  /** 正在请求中的上下文 key：防止同一上下文并发拉取候选集（请求风暴） */
  const languageCatalogPending = useRef<Set<string>>(new Set());
  /** 当前渲染对应的语言目录上下文与 key（随 URL 状态同步） */
  const languageCatalogContext = useMemo(
    () => ({
      window: timeWindow,
      dimension,
      date: date ?? null,
      topic: filters.topic,
      keyword: filters.keyword,
    }),
    [timeWindow, dimension, date, filters.topic, filters.keyword],
  );
  const languageCatalogKey = buildLanguageCatalogKey(languageCatalogContext);
  /** 最新上下文 key；补拉请求返回时若用户已切换上下文则不再写入当前展示列表 */
  const latestCatalogKeyRef = useRef(languageCatalogKey);
  latestCatalogKeyRef.current = languageCatalogKey;

  // 上下文切换时立即把展示目录切换到新 key 的缓存（无缓存则清空），
  // 避免在新目录返回前继续展示另一日期/筛选上下文的旧目录（P2-12）
  useEffect(() => {
    setLanguageCatalog(languageCatalogCache.current.get(languageCatalogKey) ?? []);
  }, [languageCatalogKey]);
  /**
   * 最近一次成功的主响应所属的语言目录上下文 key（仅无 language 筛选时记录）。
   * 用来避免切换筛选后旧 data 仍停留在 state 时被误存到新上下文（P2-12）。
   */
  const responseCatalogKeyRef = useRef<string | null>(null);

  const queryKey = useMemo(
    () =>
      new URLSearchParams({
        window: timeWindow,
        dimension,
        ...(date ? { date } : {}),
        ...(filters.language ? { language: filters.language } : {}),
        ...(filters.topic ? { topic: filters.topic } : {}),
        ...(filters.keyword ? { keyword: filters.keyword } : {}),
      }).toString(),
    [timeWindow, dimension, date, filters.language, filters.topic, filters.keyword],
  );

  useEffect(() => {
    const controller = new AbortController();
    // 记录本次请求对应的语言目录上下文：响应回来时只有上下文一致才缓存目录
    const requestCatalogKey = buildLanguageCatalogKey({
      window: timeWindow,
      dimension,
      date: date ?? null,
      topic: filters.topic,
      keyword: filters.keyword,
    });
    // 首次加载展示整页骨架屏；后续切参数/手动刷新只在工具栏显示旋转态，
    // 不把已经渲染好的榜单/图表卸载掉，避免用户切个语言筛选就看到整屏闪烁。
    if (!data) setStatus('loading');
    setRefreshing(true);

    fetch(`/api/rankings?${queryKey}`, { signal: controller.signal })
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        if (!res.ok) {
          // 把 HTTP 状态附在错误上：404 需要区分「该日期没有快照」并自动退回实时，
          // 而普通 5xx 必须留在错误态里让用户重试，两者处理方式不同。
          const error = new Error(body?.error ?? `请求失败（${res.status}）`) as Error & {
            status?: number;
          };
          error.status = res.status;
          throw error;
        }
        return body as RankingsResponse;
      })
      .then((body) => {
        if (controller.signal.aborted) return;
        // 带 language 的响应 languages 已被收窄，不能作为语言候选目录缓存
        responseCatalogKeyRef.current = filters.language ? null : requestCatalogKey;
        setData(body);
        setStatus('success');
        setErrorMessage(null);
        setLastSuccessAt(new Date().toISOString());
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        // 契约：所选日期没有快照时返回 404 + { error: '该日期没有快照' }。
        // 这不是服务故障，而是「该日期不可选」：提示用户并自动移除 date 回到实时，
        // 不能把页面停在错误态——用户会误以为整个仪表盘挂了，且没有明显出口。
        const status = (error as { status?: number } | null)?.status;
        if (
          status === 404 &&
          error instanceof Error &&
          error.message.includes('该日期没有快照')
        ) {
          pushToast('error', `${error.message}，已切回实时视图`);
          updateParams({ date: undefined });
          return;
        }
        // 历史 all 的 400 同样不是服务故障：兜底回退到 weekly 并提示，
        // 而不是把页面停在错误态（正常路径下 resolveWindowForView 已提前避免发送该请求）。
        if (
          isHistoricalAllUnsupportedError(
            status,
            error instanceof Error ? error.message : undefined,
          )
        ) {
          pushToast('info', '历史快照不支持「全部时间」，已切换到「本周」视图');
          updateParams({ window: undefined });
          return;
        }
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
  // 语言候选目录：保证选中一种语言后仍能切换到其他语言（P2-10 / P2-12）
  // ---------------------------------------------------------------------
  // 无 language 筛选时，主请求本身就是「未按语言收窄」的数据，顺手把目录缓存到
  // 当前上下文 key。必须校验响应所属 key 与当前上下文一致，防止切换日期/筛选后
  // 旧响应被错误写入新上下文。
  useEffect(() => {
    if (status !== 'success' || !data || filters.language) return;
    if (responseCatalogKeyRef.current !== languageCatalogKey) return;
    // 上游不可用时 languages 为空，不能用空目录覆盖已有缓存
    if (isUpstreamUnavailable(data)) return;
    const list = extractLanguages(data.languages);
    if (list.length === 0) return;
    languageCatalogCache.current.set(languageCatalogKey, list);
    setLanguageCatalog(list);
  }, [status, data, filters.language, languageCatalogKey]);

  // 深链直接带 language（或刷新后仍带筛选）时，从未拿到过未筛选的响应，
  // 需要补一次「不带 language」的轻量请求。请求携带当前 window、历史 date 与
  // topic/keyword 筛选上下文，缓存按同一上下文 key 去重，避免跨日期/筛选串用目录。
  useEffect(() => {
    if (!filters.language) return;
    const cached = languageCatalogCache.current.get(languageCatalogKey);
    if (cached) {
      setLanguageCatalog(cached);
      return;
    }
    if (languageCatalogPending.current.has(languageCatalogKey)) return;
    languageCatalogPending.current.add(languageCatalogKey);

    const requestKey = languageCatalogKey;
    const controller = new AbortController();
    const search = buildLanguageCatalogSearch(languageCatalogContext);
    fetch(`/api/rankings?${search}`, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as RankingsResponse;
      })
      .then((body) => {
        if (!body || isUpstreamUnavailable(body)) return;
        const list = extractLanguages(body.languages);
        if (list.length === 0) return;
        languageCatalogCache.current.set(requestKey, list);
        // 只有当前仍处于同一上下文时才更新展示，避免慢响应覆盖新上下文
        if (latestCatalogKeyRef.current === requestKey) setLanguageCatalog(list);
      })
      .catch(() => {
        // 拿不到候选集时下拉退化为「当前语言 + 全部语言」，不影响主流程
      })
      .finally(() => {
        languageCatalogPending.current.delete(requestKey);
      });

    return () => {
      controller.abort();
      // 依赖变化（如切换窗口/日期）时立刻释放占位，新上下文才能发起自己的请求
      languageCatalogPending.current.delete(requestKey);
    };
  }, [filters.language, languageCatalogKey, languageCatalogContext]);

  // ---------------------------------------------------------------------
  // 惰性快照：挂载后若今天还没写过快照，静默触发一次
  // ---------------------------------------------------------------------
  const autoSnapshotTriggered = useRef(false);
  useEffect(() => {
    // 历史视图下不允许写快照：快照记录的是「此刻」的上游数据，
    // 与用户正在查看的历史日期无关，写入只会污染当天的实时快照。
    // 必须在改动 autoSnapshotTriggered 之前 return，否则之后切回实时
    // 时会被误判为「本次挂载已经触发过」而不再补快照。
    if (isHistorical) return;
    // 已知服务端启用了快照令牌时同样跳过：浏览器不可能携带密钥，
    // 每次挂载都发一次注定 401 的请求没有意义（数据由定时任务补）。
    if (snapshotBlocked) return;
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
  }, [status, data, isHistorical, snapshotBlocked]);

  // ---------------------------------------------------------------------
  // 手动快照
  // ---------------------------------------------------------------------
  const [snapshotting, setSnapshotting] = useState(false);
  const handleSnapshot = useCallback(async () => {
    // 按钮在历史视图已被禁用，这里再做一次防御：避免将来有人绕过 UI 直接调用
    if (isHistorical || snapshotBlocked) return;
    setSnapshotting(true);
    try {
      const res = await fetch('/api/snapshot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ window: timeWindow }),
      });
      const body = (await res.json().catch(() => null)) as SnapshotResponse | null;
      // 401 是「服务端启用了快照令牌」的稳定状态，不是偶发故障：
      // 直接把按钮锁死并用用户能懂的话说明后续数据来源，避免反复失败。
      if (res.status === 401) {
        setSnapshotBlocked(true);
        pushToast(
          'info',
          '快照写入已启用令牌保护，页面按钮不可用；数据会由每日定时任务自动更新',
        );
        return;
      }
      // 503 + {ok:false} 等失败响应必须同时看 HTTP 状态
      // 与业务标记；只有真正成功才提示完成并刷新榜单。
      if (!res.ok || body?.ok !== true) {
        throw new Error(body?.error ?? `快照失败（${res.status}）`);
      }
      // 元数据补全只是附属步骤，失败数为 0 时不必打扰用户；有尝试才附带展示
      const enriched = body.enriched;
      const enrichmentText =
        enriched && enriched.attempted > 0
          ? `，补全元数据 ${enriched.succeeded}/${enriched.attempted}`
          : '';
      pushToast(
        'success',
        `快照完成：写入 ${body.repos ?? 0} 个仓库、${body.snapshots ?? 0} 条记录${enrichmentText}`,
      );
      setReloadToken((t) => t + 1);
    } catch (error) {
      pushToast('error', error instanceof Error ? error.message : '快照失败');
    } finally {
      setSnapshotting(false);
    }
  }, [timeWindow, pushToast, isHistorical, snapshotBlocked]);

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

  const activeFilters = hasActiveFilters(filters);

  // 名次变化列是否展示：后端显式 rankDeltaAvailable + 前端 hasActiveFilters 共同决定；
  // 不适用时整列隐藏，避免把 rankDelta=null（不适用）误渲染为「新上榜」（P1-8 / P2-17）。
  const showRankDelta = shouldShowRankDelta({
    isHistorical,
    hasActiveFilters: activeFilters,
    dimension,
    timeWindow,
    rankDeltaAvailable: data?.rankDeltaAvailable,
    // 传入当前渲染响应所属窗口/维度：切换参数后新响应到达前旧数据不匹配会被隐藏
    responseWindow: data?.window,
    responseDimension: data?.dimension,
  });

  /**
   * 「全部时间」+ 「新星仓库」是一对没有意义的组合：
   * 全部窗口没有「新建」语义（服务端按契约返回空的 newRepos），
   * 选到一起时榜单永远为空，空态还会误导用户「换一个更长的时间窗口」——已经是最长。
   * 所以谁后选谁赢：后选的维度/窗口把另一个自动纠正到最近的合法值，并给一条 info 提示。
   */
  const handleWindowChange = (nextWindow: TimeWindow) => {
    // 历史视图不支持 all：按钮已禁用，这里再兜底一次（键盘/程序化触发），
    // 只提示不写 URL，避免把页面带进必然 400 的状态。
    if (isHistorical && !isWindowSupportedForHistorical(nextWindow)) {
      pushToast('info', '历史快照不支持「全部时间」，请选择今日 / 本周 / 本月');
      return;
    }
    if (nextWindow === 'all' && dimension === 'new-repos') {
      updateParams({ window: 'all', dimension: undefined });
      pushToast('info', '「全部时间」不区分新建仓库，已切换回 Star 增量榜');
      return;
    }
    updateParams({ window: nextWindow === 'weekly' ? undefined : nextWindow });
  };

  const handleDimensionChange = (nextDimension: RankingDimension) => {
    // timeWindow 已由 resolveWindowForView 纠正过，历史模式下不会出现 all；
    // 实时 all + new-repos 的既有联动保持原样。
    if (nextDimension === 'new-repos' && timeWindow === 'all') {
      updateParams({ dimension: 'new-repos', window: 'monthly' });
      pushToast('info', '「全部时间」不区分新建仓库，已切到本月');
      return;
    }
    updateParams({ dimension: nextDimension === 'star-delta' ? undefined : nextDimension });
  };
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

  // 历史视图不提示覆盖度：覆盖度描述的是「实时榜单能算出多少精确增量」，
  // 而历史快照本来就没有增量（契约里 delta 恒为 null），提示只会制造困惑。
  const coverageInsufficient =
    !isHistorical && !!data && timeWindow !== 'all' && data.coverageDays < WINDOWS[timeWindow].days;

  /**
   * 候选池是否合并了每日追踪池条目。
   *
   * 追踪池增量是「每天按 star 取前 1000 仓做快照、再用本地差分算出」的，
   * 天然滞后一天；若不在增量说明里点明，用户会把它当成实时增量。
   * 历史快照视图本来就不展示实时增量，因此那里不提示；实时视图下与覆盖度提示
   * 共用同一个提示条（覆盖度不足时在同一段文案后追加一句）。
   */
  const showUniverseNotice = !isHistorical && data?.universeTracked === true;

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
        availableDates={availableDates}
        historicalDate={isHistorical ? historicalDate : null}
        onSelectDate={(next) => updateParams({ date: next ?? undefined })}
        snapshotDisabled={isHistorical || snapshotBlocked}
        snapshotDisabledHint={
          snapshotBlocked
            ? '快照写入已启用令牌保护，数据由每日定时任务自动更新'
            : undefined
        }
      />

      {isHistorical ? (
        // 历史视图的顶部提示条：优先级高于 coverage 提示，两者互斥。
        // 这里不展示「数据可能已过期」，因为历史快照本来就是过去的定点数据。
        <div className="glass-card flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-xl border-accent/30 px-5 py-3.5 text-[13px] leading-relaxed text-muted">
          <HistoryIcon className="size-4 shrink-0 text-accent" />
          <p className="flex-1">
            <span className="font-medium text-ink">历史快照 · {historicalDate}</span>
            <span className="ml-1.5">
              展示该日快照的榜单与仓库规模，增量数据不参与计算；「快照」与自动快照已停用。
            </span>
          </p>
          <button
            type="button"
            onClick={() => updateParams({ date: undefined })}
            className="focus-ring rounded-lg border border-line px-2.5 py-1 font-medium text-muted transition hover:border-line-strong hover:text-ink"
          >
            返回实时
          </button>
        </div>
      ) : data && (coverageInsufficient || showUniverseNotice) ? (
        // 覆盖度不足与追踪池说明共用同一个提示条：两者都在解释「增量从哪来」，
        // 合并展示既不新增遮挡层，也避免同一页面出现两条语义相近的横幅。
        <div className="glass-card flex items-start gap-2.5 rounded-xl px-5 py-3.5 text-[13px] leading-relaxed text-muted">
          <HistoryIcon className="mt-0.5 size-4 shrink-0 text-accent-2" />
          <p>
            {coverageInsufficient ? (
              <>
                历史数据积累中（快照覆盖 {data.coverageDays} 天，该窗口精确增量需{' '}
                {WINDOWS[timeWindow].days} 天），增量暂以 Trending 官方数据为准；
                覆盖达到 {WINDOWS[timeWindow].days} 天后将自动切换为精确的快照差值。
              </>
            ) : null}
            {showUniverseNotice ? (
              // 规格要求的原句，点明滞后来源；覆盖度文案存在时用空格分隔成两句话。
              <span className={coverageInsufficient ? 'ml-1.5' : undefined}>
                部分增量来自每日快照追踪池，最多每天更新一次。
              </span>
            ) : null}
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
            historical={isHistorical}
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
                data={{
                  ...data,
                  // 兼容旧服务端缺省：图表不消费该字段，补默认值即可满足 DashboardData 类型
                  rankDeltaAvailable: data.rankDeltaAvailable ?? false,
                  items: tableItems.length > 0 ? tableItems : data.items,
                }}
                trendPoints={trendPoints}
                trendRepoName={topRepoFullName}
                onOpenDetail={openDetail}
                historical={isHistorical}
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
