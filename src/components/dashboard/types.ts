import type {
  DashboardData,
  DeltaSource,
  RepoRecord,
  SnapshotPoint,
  TimeWindow,
} from '@/lib/types';

/**
 * 页面层使用的接口响应类型。
 *
 * 这里刻意不从 `@/lib/rankings/service` 导入 DashboardResult：
 * service 会间接依赖服务端专有的数据库访问层（D1 绑定、node 内置模块等），
 * 虽然 `import type` 会被编译期擦除，但把前端类型与后端实现解耦，
 * 可以避免以后误把运行时值带进客户端包。
 */
export type RankingsResponse = Omit<DashboardData, 'rankDeltaAvailable'> & {
  /** 筛选后（截断前）的总数 */
  total: number;
  /** 服务端实际生效的条数上限 */
  limit: number;
  /** 窗口展示文案，如「本周新增」 */
  windowLabel: string;
  /** 当前返回条目中最主要的增量来源 */
  deltaSource: DeltaSource;
  /** 各增量来源的条目计数 */
  deltaSources: Record<DeltaSource, number>;
  /**
   * 本次响应是否来自历史快照（请求带 `date` 且该日有快照时为 true）。
   *
   * 之所以是可选字段：后端的历史查询能力是分批合入的，旧服务端不会返回它；
   * 前端必须把「字段缺省」当作「实时视图」，不能因为取不到就误判为历史。
   * 历史视图下所有条目的 `delta` 均为 null、`deltaSource` 为 'insufficient'、
   * `rankDelta` 为 null（快照只保存当日排名与总量，没有增量语义）。
   */
  historical?: boolean;
  /** 历史视图对应的快照日期（`YYYY-MM-DD`）；实时视图为 null 或缺省 */
  snapshotDate?: string | null;
  /**
   * 名次变化是否适用（P2-17）。
   *
   * 在 `RankingsResponse` 中用 `Omit<DashboardData, 'rankDeltaAvailable'>` 改写为可选：
   * 服务端契约里该字段必填，但前端运行时仍需兼容尚未返回该字段的旧服务端——
   * 缺省时回退到「star-delta + 非 all 窗口」的旧判断；为 false 时表示
   * `rankDelta=null` 是「不适用」（筛选/历史/非增量维度）而不是「新上榜」。
   */
  rankDeltaAvailable?: boolean;
  /**
   * 本次榜单的候选池是否合并了「每日追踪池」的增量条目。
   *
   * 可选是刻意的：旧服务端不会返回该字段，前端不能把缺省当成 true 而凭空提示；
   * 只有服务端明确标记 true 时，才在增量说明里追加「追踪池最多每天更新一次」，
   * 避免用户把按天差分的快照增量误认为实时数据。
   */
  universeTracked?: boolean;
};

/** `GET /api/repos/[...slug]` 的响应体 */
export interface RepoDetailResponse {
  fullName: string;
  repo: RepoRecord;
  window: TimeWindow;
  history: SnapshotPoint[];
  delta: number | null;
  deltaSource: DeltaSource;
}

/**
 * 一次快照接口的返回体。
 *
 * 之所以所有字段都是可选的：后端在不同失败路径下返回的字段并不统一——
 * - 成功：`{ ok: true, window, date, repos, snapshots, sources }`；
 * - 两条上游都不可用（503）：`{ ok: false, error, sources }`；
 * - 其他写入失败（500）：`{ error, requestId, detail? }`；请求体非法（400）/ 跨站请求（403）：`{ error }`，
 *   甚至不带 `ok` 字段。
 * 调用方必须显式判断 `res.ok && body?.ok === true` 才能当作成功处理，
 * 不能只看 HTTP 状态或只看 `ok` 字段其中之一。
 */
export interface SnapshotResponse {
  ok?: boolean;
  window?: TimeWindow;
  date?: string;
  repos?: number;
  snapshots?: number;
  sources?: { trending: boolean; search: boolean };
  /** 失败时的错误描述 */
  error?: string;
  /** 500 失败时附带的原始异常信息，仅用于排查，不直接展示给用户 */
  detail?: string;
  /**
   * 快照成功后的元数据补全统计（可选）。
   * 后端只把 `createdAt`/`pushedAt` 等缺失字段的补全当作附属步骤，
   * 失败不影响快照成功语义，因此它只用于 toast 文案，不参与成功判定。
   * `skipped` 与 `budgetExhausted` 为 P1-7 新增的可选字段：旧服务端不返回时要保持兼容。
   */
  enriched?: {
    attempted: number;
    succeeded: number;
    failed: number;
    skipped?: number;
    budgetExhausted?: boolean;
  };
}

/** 页面中统一的异步请求状态 */
export type LoadStatus = 'loading' | 'success' | 'error';
