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
export type RankingsResponse = DashboardData & {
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
 * - 其他写入失败（500）/ 请求体非法（400）/ 跨站请求（403）：`{ error, detail? }`，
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
}

/** 页面中统一的异步请求状态 */
export type LoadStatus = 'loading' | 'success' | 'error';
