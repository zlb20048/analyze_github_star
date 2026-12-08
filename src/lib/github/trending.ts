import * as cheerio from 'cheerio';
import { withCache } from '../cache';
import type { CachedResult, RepoRecord, TimeWindow, TrendingEntry } from '../types';
import { rawFetch } from './client';

/** Trending 页面的缓存时长：10 分钟，兼顾新鲜度与匿名限流 */
const TRENDING_TTL_MS = 10 * 60 * 1000;
const TRENDING_URL = 'https://github.com/trending';

/** 从仓库行文本中解析「1,039 stars this week」形式的增量 */
function parseDelta(rowText: string): number | null {
  const match = rowText.match(/([\d,]+)\s+stars?\s+(?:today|this week|this month)/i);
  if (!match) return null;
  const value = Number.parseInt(match[1].replace(/,/g, ''), 10);
  return Number.isFinite(value) ? value : null;
}

/** 从形如 "1,234" 的文本中取整数 */
function parseCount(text: string): number {
  const digits = text.replace(/[^\d]/g, '');
  return digits ? Number.parseInt(digits, 10) : 0;
}

/**
 * 解析 Trending HTML。
 * 独立成纯函数便于用 fixture 做单测；页面改版时这里会返回空数组，
 * 由上层记录错误并降级，而不是让整个页面崩溃。
 */
export function parseTrendingHtml(html: string, window: TimeWindow): TrendingEntry[] {
  const $ = cheerio.load(html);
  const entries: TrendingEntry[] = [];

  $('article.Box-row').each((_, element) => {
    const $row = $(element);
    const href = $row.find('h2 a').first().attr('href')?.trim() ?? '';
    const fullName = href.replace(/^\/+/, '').replace(/\/+$/, '');
    // 只接受 owner/name 形式，过滤掉 Trending 顶部的导航链接
    if (!/^[^/]+\/[^/]+$/.test(fullName)) return;

    const [owner, name] = fullName.split('/');
    const rowText = $row.text();
    const delta = parseDelta(rowText);
    const language = $row.find('[itemprop="programmingLanguage"]').first().text().trim();

    const stars = parseCount($row.find('a[href$="/stargazers"]').first().text());
    const forks = parseCount($row.find('a[href$="/forks"]').first().text());
    const description = $row.find('p').first().text().trim();

    const repo: RepoRecord = {
      fullName,
      owner,
      name,
      description: description || null,
      language: language || null,
      stars,
      forks,
      issues: 0,
      createdAt: null,
      pushedAt: null,
      license: null,
      topics: [],
      url: `https://github.com/${fullName}`,
      avatarUrl: `https://github.com/${owner}.png?size=64`,
    };

    // 解析失败必须保留 null：0 是合法增量，把它当作「有数据」会让
    // computeDelta 产生 deltaSource='trending'，并污染快照与排序。
    entries.push({ repo, delta, rank: entries.length + 1 });
  });

  return entries;
}

/**
 * 获取指定窗口的 Trending 榜单。
 * 解析失败会抛出错误，使 withCache 有机会返回旧数据；无旧数据时由上层捕获。
 */
export async function fetchTrending(window: TimeWindow): Promise<CachedResult<TrendingEntry[]>> {
  if (window === 'all') {
    return { value: [], stale: false, fetchedAt: new Date().toISOString() };
  }

  const key = `trending:${window}:v1`;
  return withCache<TrendingEntry[]>(key, TRENDING_TTL_MS, async () => {
    // 必须走 rawFetch（而不是裸 fetch）：否则这次请求绕过统一的超时与并发
    // 控制，一旦网络/代理握手卡住就会让整个仪表盘无限期等待（见 client.ts
    // 顶部关于 EnvHttpProxyAgent 不响应 AbortSignal 的说明）。
    const res = await rawFetch(`${TRENDING_URL}?since=${window}`, {
      headers: {
        // 使用常见浏览器 UA，避免被返回精简页面
        'User-Agent': 'Mozilla/5.0 (compatible; github-pulse-dashboard/0.1)',
        Accept: 'text/html,application/xhtml+xml',
      },
    });

    if (!res.ok) {
      throw new Error(`Trending 请求失败：HTTP ${res.status}`);
    }

    const entries = parseTrendingHtml(await res.text(), window);
    if (entries.length === 0) {
      // 页面结构变更或反爬拦截：抛错以触发缓存降级并留下可诊断日志
      console.warn(`[trending] 未解析到任何仓库（window=${window}），可能是页面结构变更`);
      throw new Error('Trending 解析失败：未找到仓库行');
    }
    return entries;
  });
}
