import type { RepoRecord, SnapshotPoint, TimeWindow } from '../types';
import {
  chunkValues,
  ensureSchema,
  runBatched,
  type DbStatement,
} from './driver';

/**
 * 数据访问层。
 *
 * 四条表（repos / snapshots / ranks / http_cache）的 SQL 与本地 SQLite 版本完全一致，
 * 具体跑在 D1 还是 SQLite 上由驱动决定（见 ./driver.ts），因此这里只写方言无关的语句。
 *
 * 与改造前的重要差异：
 * 1. 所有函数都变成异步的——Workers 里没有常驻连接，D1 的 API 本身就是 Promise；
 * 2. 事务改为语句批（runBatched）——D1 只提供 batch()，语句批在 D1 内是原子的；
 * 3. 表结构由 ensureSchema() 在每个隔离环境首次使用时自举，D1 没有可预置的空库文件。
 */

/** upsertRepos 的可选行为 */
export interface UpsertReposOptions {
  /**
   * 半量写入：仅更新能确定的字段，缺失字段保留数据库中的旧值。
   * Trending 来源的仓库没有 createdAt/pushedAt/license，topics 固定为 []、issues 固定为 0；
   * 若按全量覆盖，这些占位值会每天擦除 Search 已经富化的真实元数据。
   */
  partial?: boolean;
}

/**
 * 生成 upsert 语句的 ON CONFLICT 子句。
 *
 * 全量与半量使用不同的表达式：
 * - 全量来自 Search，元数据完整，直接覆盖；
 * - 半量来自 Trending，只更新页面能确定的字段：
 *   createdAt/pushedAt/license 为 NULL 时保留旧值；topics 为 '[]' 时保留旧值；
 *   issues 为 0 时保留旧值（那只是占位）。
 */
function buildConflictClause(partial: boolean): string {
  if (!partial) {
    return `
      owner = excluded.owner,
      name = excluded.name,
      description = excluded.description,
      language = excluded.language,
      stars = excluded.stars,
      forks = excluded.forks,
      issues = excluded.issues,
      created_at = excluded.created_at,
      pushed_at = excluded.pushed_at,
      license = excluded.license,
      topics = excluded.topics,
      updated_at = excluded.updated_at`;
  }
  return `
      owner = excluded.owner,
      name = excluded.name,
      description = excluded.description,
      language = excluded.language,
      stars = excluded.stars,
      forks = excluded.forks,
      issues = CASE WHEN excluded.issues > 0 THEN excluded.issues ELSE repos.issues END,
      created_at = COALESCE(excluded.created_at, repos.created_at),
      pushed_at = COALESCE(excluded.pushed_at, repos.pushed_at),
      license = COALESCE(excluded.license, repos.license),
      topics = CASE WHEN excluded.topics != '[]' THEN excluded.topics ELSE repos.topics END,
      updated_at = excluded.updated_at`;
}

/**
 * 批量写入/更新仓库基础信息。
 *
 * @param repos 仓库记录
 * @param options partial=true 时启用「缺失字段不覆盖」语义：
 *   - createdAt/pushedAt/license 为 null 时保留旧值（Trending 永远拿不到这些字段）；
 *   - topics 为 `[]` 时保留旧值（Trending 不解析 topic）；
 *   - issues 为 0 时保留旧值（Trending 不展示 issue 数，0 只是占位）；
 *   - stars/forks/language/description 在快照时总能从页面确定，照常覆盖。
 */
export async function upsertRepos(repos: RepoRecord[], options: UpsertReposOptions = {}): Promise<void> {
  if (repos.length === 0) return;

  const database = await ensureSchema();
  const sql = `
    INSERT INTO repos (full_name, owner, name, description, language, stars, forks, issues,
                       created_at, pushed_at, license, topics, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(full_name) DO UPDATE SET${buildConflictClause(Boolean(options.partial))}
  `;

  const now = new Date().toISOString();
  const statements: DbStatement[] = repos.map((repo) => ({
    sql,
    params: [
      repo.fullName,
      repo.owner,
      repo.name,
      repo.description,
      repo.language,
      repo.stars,
      repo.forks,
      repo.issues,
      repo.createdAt,
      repo.pushedAt,
      repo.license,
      JSON.stringify(repo.topics),
      now,
    ],
  }));

  await runBatched(database, statements);
}

/** repos 表的行结构（topics 以 JSON 文本存储） */
interface RepoRow {
  full_name: string;
  owner: string;
  name: string;
  description: string | null;
  language: string | null;
  stars: number;
  forks: number;
  issues: number;
  created_at: string | null;
  pushed_at: string | null;
  license: string | null;
  topics: string;
}

/** 把数据库行映射成领域对象 */
function mapRepoRow(row: RepoRow): RepoRecord {
  let topics: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.topics);
    if (Array.isArray(parsed)) {
      topics = parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    // topics 历史上可能被写坏，解析失败时降级为空数组而不是让接口 500
    topics = [];
  }

  return {
    fullName: row.full_name,
    owner: row.owner,
    name: row.name,
    description: row.description,
    language: row.language,
    stars: row.stars,
    forks: row.forks,
    issues: row.issues,
    createdAt: row.created_at,
    pushedAt: row.pushed_at,
    license: row.license,
    topics,
    url: `https://github.com/${row.full_name}`,
    avatarUrl: `https://github.com/${row.owner}.png?size=64`,
  };
}

/**
 * 读取单个仓库的基础信息；不存在时返回 null。
 * 详情接口优先使用本地数据，因此断网时仍能展示已知仓库。
 */
export async function getRepo(fullName: string): Promise<RepoRecord | null> {
  const database = await ensureSchema();
  const row = await database.first<RepoRow>(
    `SELECT full_name, owner, name, description, language, stars, forks, issues,
            created_at, pushed_at, license, topics
     FROM repos WHERE full_name = ?`,
    [fullName],
  );
  return row ? mapRepoRow(row) : null;
}

/**
 * 记录某天的快照与榜单名次。
 * 同一天重复调用是幂等的（覆盖），符合「每日一条」的快照语义。
 */
export async function recordSnapshots(
  date: string,
  window: TimeWindow,
  entries: Array<{ fullName: string; stars: number; forks: number; issues: number; rank: number }>,
): Promise<void> {
  if (entries.length === 0) return;
  const database = await ensureSchema();

  const snapSql = `
    INSERT INTO snapshots (full_name, date, stars, forks, issues)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(full_name, date) DO UPDATE SET
      stars = excluded.stars,
      forks = excluded.forks,
      issues = excluded.issues
  `;
  const rankSql = `
    INSERT INTO ranks (date, window, full_name, rank)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(date, window, full_name) DO UPDATE SET rank = excluded.rank
  `;

  const statements: DbStatement[] = [];
  for (const entry of entries) {
    statements.push({ sql: snapSql, params: [entry.fullName, date, entry.stars, entry.forks, entry.issues] });
    statements.push({ sql: rankSql, params: [date, window, entry.fullName, entry.rank] });
  }

  await runBatched(database, statements);
}

/** 读取单个仓库在指定日期的快照；没有则返回 null */
export async function getSnapshotAt(fullName: string, date: string): Promise<SnapshotPoint | null> {
  const database = await ensureSchema();
  const row = await database.first<SnapshotPoint>(
    'SELECT date, stars, forks, issues FROM snapshots WHERE full_name = ? AND date = ?',
    [fullName, date],
  );
  return row ?? null;
}

/** 计算「最近 N 天」的起始日期（UTC，YYYY-MM-DD） */
function daysAgoDate(days: number): string {
  const from = new Date();
  from.setUTCDate(from.getUTCDate() - days);
  return from.toISOString().slice(0, 10);
}

/** 读取仓库最近 N 天的快照，按日期升序；缺失日期不会补零 */
export async function getSnapshotHistory(fullName: string, days: number): Promise<SnapshotPoint[]> {
  const histories = await getSnapshotHistories([fullName], days);
  return histories.get(fullName) ?? [];
}

/**
 * 批量读取多个仓库最近 N 天的快照。
 *
 * 为什么需要批读：榜单一次要算几十个仓库的增量，若逐个查询，
 * 在 Workers 里就是几十次到 D1 的往返（每次都是真实网络跳），首屏会明显变慢。
 * 这里按参数上限分块，查询次数从 O(仓库数) 降到 O(仓库数 / 90)。
 *
 * @returns key 为仓库全名；没有快照的仓库不会出现在 Map 中（调用方按空数组处理）
 */
export async function getSnapshotHistories(
  fullNames: string[],
  days: number,
): Promise<Map<string, SnapshotPoint[]>> {
  const result = new Map<string, SnapshotPoint[]>();
  if (fullNames.length === 0) return result;

  const database = await ensureSchema();
  const fromDate = daysAgoDate(days);
  const unique = Array.from(new Set(fullNames));

  for (const chunk of chunkValues(unique)) {
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = await database.all<SnapshotPoint & { full_name: string }>(
      `SELECT full_name, date, stars, forks, issues FROM snapshots
       WHERE full_name IN (${placeholders}) AND date >= ? ORDER BY date ASC`,
      [...chunk, fromDate],
    );
    for (const row of rows) {
      const point: SnapshotPoint = {
        date: row.date,
        stars: row.stars,
        forks: row.forks,
        issues: row.issues,
      };
      const bucket = result.get(row.full_name);
      if (bucket) bucket.push(point);
      else result.set(row.full_name, [point]);
    }
  }

  return result;
}

/** 读取所有快照中出现过的最早日期，用于计算 coverageDays */
export async function getEarliestSnapshotDate(): Promise<string | null> {
  const database = await ensureSchema();
  const row = await database.first<{ d: string | null }>('SELECT MIN(date) AS d FROM snapshots');
  return row?.d ?? null;
}

/** 读取某仓库在指定日期与窗口下的名次 */
export async function getRankAt(fullName: string, window: string, date: string): Promise<number | null> {
  const database = await ensureSchema();
  const row = await database.first<{ rank: number }>(
    'SELECT rank FROM ranks WHERE full_name = ? AND window = ? AND date = ?',
    [fullName, window, date],
  );
  return row?.rank ?? null;
}

/**
 * 读取某个窗口在某天记录的全部名次。
 *
 * 榜单计算 rankDelta 需要「上一同日」的名次，一次读完整张榜（约 100 行）
 * 比逐仓库查询省掉几十次 D1 往返。
 */
export async function getRanksAt(window: string, date: string): Promise<Map<string, number>> {
  const database = await ensureSchema();
  const rows = await database.all<{ full_name: string; rank: number }>(
    'SELECT full_name, rank FROM ranks WHERE window = ? AND date = ?',
    [window, date],
  );
  return new Map(rows.map((row) => [row.full_name, row.rank]));
}

/** 读取缓存的原始 JSON；过期与否由调用方判断 */
export async function readHttpCache(
  key: string,
): Promise<{ payload: unknown; fetchedAt: string; expiresAt: string } | null> {
  const database = await ensureSchema();
  const row = await database.first<{ payload: string; fetched_at: string; expires_at: string }>(
    'SELECT payload, fetched_at, expires_at FROM http_cache WHERE key = ?',
    [key],
  );
  if (!row) return null;
  try {
    return { payload: JSON.parse(row.payload), fetchedAt: row.fetched_at, expiresAt: row.expires_at };
  } catch {
    // 缓存内容损坏时视为未命中，避免污染整条链路
    return null;
  }
}

/** 写入/覆盖缓存条目 */
export async function writeHttpCache(key: string, payload: unknown, ttlMs: number): Promise<void> {
  const database = await ensureSchema();
  const now = new Date();
  const expires = new Date(now.getTime() + ttlMs);
  await database.run(
    `INSERT INTO http_cache (key, payload, fetched_at, expires_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       payload = excluded.payload,
       fetched_at = excluded.fetched_at,
       expires_at = excluded.expires_at`,
    [key, JSON.stringify(payload), now.toISOString(), expires.toISOString()],
  );
}
