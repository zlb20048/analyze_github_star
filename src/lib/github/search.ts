import { withCache } from '../cache';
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
  const key = `repo:${fullName.toLowerCase()}:v1`;
  return withCache<RepoRecord>(key, DETAIL_TTL_MS, async () => {
    const data = await ghJsonOrNull<SearchItem>(`${REPO_URL}/${fullName}`);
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
