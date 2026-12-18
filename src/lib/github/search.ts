import { withCache } from '../cache';
import { InvalidRepoFullNameError, encodeRepoFullNamePath } from '../repo-name';
import type { CachedResult, RepoRecord } from '../types';
import { ghJson, ghJsonOrNull } from './client';

/** Search API 结果的缓存时长：6 小时，显著降低匿名限流压力 */
const SEARCH_TTL_MS = 6 * 60 * 60 * 1000;
const SEARCH_URL = 'https://api.github.com/search/repositories';
/** 单仓库详情的缓存时长：30 分钟。详情只在打开抽屉时按需拉取，无需秒级新鲜度 */
const DETAIL_TTL_MS = 30 * 60 * 1000;
const REPO_URL = 'https://api.github.com/repos';

/** GitHub Search API 返回条目中我们关心的字段（保持宽松，避免因字段缺失崩溃） */
interface SearchItem {
  full_name: string;
  name: string;
  owner: { login: string; avatar_url?: string };
  description: string | null;
  language: string | null;
  stargazers_count: number;
  forks_count: number;
  open_issues_count: number;
  created_at: string;
  pushed_at: string;
  license: { spdx_id?: string | null } | null;
  topics?: string[];
  html_url: string;
}

interface SearchResponse {
  total_count: number;
  items: SearchItem[];
}

/** 把 Search API 条目转换为内部仓库模型 */
export function mapSearchItem(item: SearchItem): RepoRecord {
  return {
    fullName: item.full_name,
    owner: item.owner.login,
    name: item.name,
    description: item.description,
    language: item.language,
    stars: item.stargazers_count,
    forks: item.forks_count,
    issues: item.open_issues_count,
    createdAt: item.created_at,
    pushedAt: item.pushed_at,
    license: item.license?.spdx_id ?? null,
    topics: item.topics ?? [],
    url: item.html_url,
    avatarUrl: item.owner.avatar_url ?? `https://github.com/${item.owner.login}.png?size=64`,
  };
}

/**
 * 仓库在上游不存在（REST 详情返回 404）。
 *
 * 单独建一个错误类型而不是复用普通 Error：调用方需要把「这个仓库真的没有」
 * 与「这次请求失败了」分开处理——前者回 404，后者应保留库里的旧数据并降级。
 */
export class RepoNotFoundError extends Error {
  constructor(fullName: string) {
    super(`仓库不存在：${fullName}`);
    this.name = 'RepoNotFoundError';
  }
}

/**
 * 拉取单个仓库的完整详情（`GET /repos/{owner}/{repo}`）。
 *
 * 用途：Trending 榜单只提供 owner/name/star 等少量字段，只在 Trending 命中的仓库
 * 入库时 createdAt/pushedAt/license 都是占位空值，抽屉里会显示「未知」。
 * 该接口与 Search 条目字段同构，因此复用 mapSearchItem 转换。
 *
 * 上游 404 抛出 RepoNotFoundError（不写入缓存，避免把「暂时查不到」永久记住）；
 * 其他失败按 withCache 的既有策略降级到旧数据或向上抛出。
 */
export async function fetchRepoDetail(fullName: string): Promise<CachedResult<RepoRecord>> {
  // 进入缓存与上游前先校验并逐段编码（P2-2）：非法全名（含 . / .. 段、超长）
  // 不得落入缓存 key 或上游 URL，直接抛专用错误由调用方处理。
  const encodedPath = encodeRepoFullNamePath(fullName);
  if (!encodedPath) throw new InvalidRepoFullNameError(fullName);
  const key = `repo:${fullName.toLowerCase()}:v1`;
  return withCache<RepoRecord>(key, DETAIL_TTL_MS, async () => {
    const data = await ghJsonOrNull<SearchItem>(`${REPO_URL}/${encodedPath}`);
    if (!data) throw new RepoNotFoundError(fullName);
    return mapSearchItem(data);
  });
}

export interface SearchOptions {
  /** GitHub 搜索限定词，例如 `created:>=2026-12-01 stars:>=10` */
  q: string;
  sort?: 'stars' | 'forks' | 'updated';
  order?: 'desc' | 'asc';
  perPage?: number;
}

/**
 * 调用 GitHub Search API 查询仓库。
 * 结果按查询条件缓存；上游限流时 withCache 会返回旧数据并标记 stale。
 */
export async function searchRepos(options: SearchOptions): Promise<CachedResult<RepoRecord[]>> {
  const { q, sort = 'stars', order = 'desc', perPage = 50 } = options;
  const cappedPerPage = Math.min(Math.max(perPage, 1), 100);
  const params = new URLSearchParams({
    q,
    sort,
    order,
    per_page: String(cappedPerPage),
  });
  const key = `search:${params.toString()}:v1`;

  return withCache<RepoRecord[]>(key, SEARCH_TTL_MS, async () => {
    const data = await ghJson<SearchResponse>(`${SEARCH_URL}?${params.toString()}`);
    return (data.items ?? []).map(mapSearchItem);
  });
}

/** 追踪池的搜索条件：GitHub Search API 最多只能翻到 1000 条结果 */
const TOP_STARS_QUERY = 'stars:>5000';
/** 追踪池最多抓取的页数；10 页 × 100 条正好是 Search API 的结果上限 */
const TOP_STARS_MAX_PAGES = 10;
/**
 * 匿名调用时收敛到的页数。
 * 未配置 GITHUB_TOKEN 时 Search 限流为 10 次/分钟，抓满 10 页会挤占其他查询配额，
 * 因此只保证覆盖前 300 名，并在日志里提示配置令牌。
 */
const TOP_STARS_PAGES_NO_TOKEN = 3;

/** 是否已经提示过「未配置 GITHUB_TOKEN，追踪池降级为 3 页」 */
let warnedMissingGithubToken = false;

/**
 * 追踪池抓取失败：所有页都没有可用数据（网络、限流或上游异常）。
 *
 * 单独定义错误类型，让 universe 层能把它转换成 `universe.ok=false` 的可识别结果，
 * 而不是把普通异常原样抛给 `/api/snapshot`。
 */
export class TopStarsFetchError extends Error {
  /** 实际尝试的页数，便于调用方记录摘要 */
  readonly pagesRequested: number;

  constructor(pagesRequested: number, cause?: unknown) {
    super(`追踪池抓取失败：${pagesRequested} 页均未取得数据`);
    this.name = 'TopStarsFetchError';
    this.pagesRequested = pagesRequested;
    if (cause instanceof Error) this.cause = cause;
  }
}

/**
 * 抓取 star 数最高的仓库，作为每日追踪池。
 *
 * 为什么串行翻页而不是并行：Search API 对匿名调用限流很严，并行请求更容易触发
 * 二级限流；串行还能在某一页失败时立刻停止，保留前面已经拿到的数据。
 * 单页失败只记录警告并返回已取到的部分，全部失败才抛出 `TopStarsFetchError`。
 *
 * 每页独立走 `withCache`：上游故障时可以降级到该页的旧缓存，且 6 小时 TTL
 * 与现有 Search 查询一致，不会让追踪池变成额外的限流来源。
 *
 * @param pages 期望抓取的页数（每页 100 条），会被收敛到 [1, 10]；
 *   无 GITHUB_TOKEN 时进一步收敛到 3 页
 * @returns repos 已按 fullName 去重；pages 为实际成功读取的页数（含空页）
 */
export async function fetchTopStarsRepos(
  pages: number,
): Promise<{ repos: RepoRecord[]; pages: number }> {
  const requested = Number.isFinite(pages)
    ? Math.min(Math.max(Math.trunc(pages), 1), TOP_STARS_MAX_PAGES)
    : 1;
  const hasToken = Boolean(process.env.GITHUB_TOKEN);
  const effectivePages = hasToken ? requested : Math.min(requested, TOP_STARS_PAGES_NO_TOKEN);

  if (!hasToken && !warnedMissingGithubToken) {
    warnedMissingGithubToken = true;
    console.warn(
      `[search] 未配置 GITHUB_TOKEN，追踪池仅抓取前 ${TOP_STARS_PAGES_NO_TOKEN} 页，覆盖率会下降`,
    );
  }

  const repos = new Map<string, RepoRecord>();
  let pagesFetched = 0;
  let lastError: unknown = null;

  for (let page = 1; page <= effectivePages; page += 1) {
    const params = new URLSearchParams({
      q: TOP_STARS_QUERY,
      sort: 'stars',
      order: 'desc',
      per_page: '100',
      page: String(page),
    });
    // 每页单独缓存：Search 的 page 参数会改变结果集，不能共用一个 key
    const key = `search:topstars:${page}:v1`;

    try {
      const result = await withCache<RepoRecord[]>(key, SEARCH_TTL_MS, async () => {
        const data = await ghJson<SearchResponse>(`${SEARCH_URL}?${params.toString()}`);
        return (data.items ?? []).map(mapSearchItem);
      });
      pagesFetched += 1;
      for (const repo of result.value) {
        // Search 结果理论上不会重复，但页码边界漂移时可能出现同一条，按全名去重
        if (!repos.has(repo.fullName)) repos.set(repo.fullName, repo);
      }
      // 空页说明已经到结果末尾，继续翻页只会浪费配额
      if (result.value.length === 0) break;
    } catch (error) {
      lastError = error;
      console.warn(
        `[search] 追踪池第 ${page}/${effectivePages} 页抓取失败，保留已取到的 ${repos.size} 条：`,
        error,
      );
      break;
    }
  }

  if (repos.size === 0) {
    throw new TopStarsFetchError(effectivePages, lastError);
  }
  return { repos: [...repos.values()], pages: pagesFetched };
}
