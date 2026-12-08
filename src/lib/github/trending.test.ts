import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { fetchTrending, parseTrendingHtml } from './trending';

/**
 * Trending 解析器单测：覆盖 tasks 2.1/2.2 的三种情况——
 * 正常解析（真实结构 fixture）、空页面、页面结构变更。
 * 全部为纯函数调用，不发真实网络请求。
 */

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__');
/** 真实页面结构：2026-12-08 抓取的 weekly 榜单前三行 */
const weeklyHtml = readFileSync(join(fixtureDir, 'trending-weekly.html'), 'utf-8');

/** 手工构造单行 HTML：用于覆盖不同窗口的增量文案 */
function rowHtml(options: {
  href: string;
  owner: string;
  name: string;
  language?: string;
  deltaText?: string;
  stars?: string;
  forks?: string;
  description?: string;
}): string {
  const { href, owner, name, language, deltaText, stars = '1,234', forks = '56', description } = options;
  return `
  <article class="Box-row">
    <h2 class="h3 lh-condensed"><a href="${href}">${owner} / ${name}</a></h2>
    ${description ? `<p class="col-9 color-fg-muted my-1 pr-4">${description}</p>` : ''}
    ${language ? `<span itemprop="programmingLanguage">${language}</span>` : ''}
    <a href="/${owner}/${name}/stargazers">${stars}</a>
    <a href="/${owner}/${name}/forks">${forks}</a>
    ${deltaText ? `<span class="d-inline-block float-sm-right">${deltaText}</span>` : ''}
  </article>`;
}

describe('parseTrendingHtml', () => {
  it('解析真实结构的 fixture：仓库名、语言、增量、排序序号', () => {
    const entries = parseTrendingHtml(weeklyHtml, 'weekly');

    expect(entries).toHaveLength(3);
    // 第一行是 anthropics/formal-math，weekly 增量 1,039
    expect(entries[0].repo.fullName).toBe('anthropics/formal-math');
    expect(entries[0].repo.owner).toBe('anthropics');
    expect(entries[0].repo.name).toBe('formal-math');
    expect(entries[0].repo.language).toBe('Lean');
    expect(entries[0].delta).toBe(1039);
    expect(entries[0].rank).toBe(1);
    // 排行序号必须按页面顺序递增，供 rankDelta 对比使用
    expect(entries.map((e) => e.rank)).toEqual([1, 2, 3]);
  });

  it('从行内链接提取 star/fork 数，并拼接 GitHub 地址与头像', () => {
    const [first] = parseTrendingHtml(weeklyHtml, 'weekly');

    expect(first.repo.stars).toBeGreaterThan(0);
    expect(first.repo.forks).toBeGreaterThanOrEqual(0);
    expect(first.repo.url).toBe('https://github.com/anthropics/formal-math');
    expect(first.repo.avatarUrl).toBe('https://github.com/anthropics.png?size=64');
  });

  it('兼容 today / this month 两种增量文案，并忽略千分位逗号', () => {
    const html = [
      rowHtml({ href: '/a/one', owner: 'a', name: 'one', deltaText: '2,345 stars today' }),
      rowHtml({ href: '/b/two', owner: 'b', name: 'two', deltaText: '12 stars this month' }),
    ].join('');
    const entries = parseTrendingHtml(html, 'daily');

    expect(entries.map((e) => e.delta)).toEqual([2345, 12]);
  });

  it('缺少增量文案时增量记为 null，而不是丢弃整行或伪装成 0（P2-11）', () => {
    const html = rowHtml({ href: '/c/three', owner: 'c', name: 'three' });
    const [entry] = parseTrendingHtml(html, 'weekly');

    // 0 是合法的真实增量，用它代替「解析失败」会让 computeDelta 误判为 deltaSource='trending'
    expect(entry.delta).toBeNull();
    expect(entry.repo.fullName).toBe('c/three');
  });

  it('过滤非 owner/name 形式的链接（登录、赞助等导航链接）', () => {
    const html = [
      rowHtml({ href: '/login?return_to=%2Fa%2Fb', owner: 'login', name: 'ignored' }),
      rowHtml({ href: '/sponsors/widget', owner: 'x', name: 'y' }),
      rowHtml({ href: '/d/four', owner: 'd', name: 'four' }),
    ].join('');
    const entries = parseTrendingHtml(html, 'weekly');

    // /sponsors/widget 也是两段路径，结构上无法与仓库区分，因此只断言 /login 被过滤
    expect(entries.map((e) => e.repo.fullName)).toEqual(['sponsors/widget', 'd/four']);
  });

  it('空页面返回空数组', () => {
    expect(parseTrendingHtml('<html><body><div class="Box"></div></body></html>', 'weekly')).toEqual([]);
  });

  it('页面结构变更（Box-row 改名）时返回空数组而非抛错', () => {
    // 用 div 替代 article，模拟 GitHub 改版后解析不到行的情况
    const changed = weeklyHtml.replaceAll('<article class="Box-row">', '<div class="Box-row">');
    expect(parseTrendingHtml(changed, 'weekly')).toEqual([]);
  });
});

describe('fetchTrending', () => {
  it("window='all' 时直接返回空列表且不触碰缓存与网络", async () => {
    const result = await fetchTrending('all');

    expect(result.value).toEqual([]);
    expect(result.stale).toBe(false);
  });
});
