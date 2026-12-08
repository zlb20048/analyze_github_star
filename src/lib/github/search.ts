import { withCache } from '../cache';
import type { CachedResult, RepoRecord } from '../types';
import { ghJson } from './client';

/** Search API 结果的缓存时长：6 小时，显著降低匿名限流压力 */
const SEARCH_TTL_MS = 6 * 60 * 60 * 1000;
const SEARCH_URL = 'https://api.github.com/search/repositories';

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
