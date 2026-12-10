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

/**
 * 读取某个窗口在某天已落库的完整名次与当日快照值。
 *
 * 历史榜单只需要 `ranks` 与 `snapshots` 两个表：前者记录名次，后者记录当天真实的
 * star/fork/issue。两表用 `(full_name, date)` 对齐，避免拿到同仓库其他日期的数值。
 * 排序在 SQL 里完成，保证调用方拿到的就是当天的名次顺序。
 *
 * D1 驱动的 `all<T>()` 返回 snake_case 列名，因此这里显式映射成 camelCase，
 * 不让数据库列名泄漏到领域层。
 */
export async function getRankedSnapshotForDate(
  window: string,
  date: string,
): Promise<Array<{ fullName: string; rank: number; stars: number; forks: number; issues: number }>> {
  const database = await ensureSchema();
  const rows = await database.all<{
    full_name: string;
    rank: number;
    stars: number;
    forks: number;
    issues: number;
  }>(
    `SELECT r.full_name AS full_name, r.rank AS rank,
            s.stars AS stars, s.forks AS forks, s.issues AS issues
     FROM ranks r
     JOIN snapshots s ON s.full_name = r.full_name AND s.date = r.date
     WHERE r.date = ? AND r.window = ?
     ORDER BY r.rank ASC`,
    [date, window],
  );
  return rows.map((row) => ({
    fullName: row.full_name,
    rank: row.rank,
    stars: row.stars,
    forks: row.forks,
    issues: row.issues,
  }));
}

/**
 * 读取存在榜单记录（`ranks`）的日期，按降序返回，最多 limitDays 个。
 *
 * 以 `ranks` 而不是 `snapshots` 为准：前端选日期是为了查榜单，
 * 只有至少写过一条名次的日期才保证「选了能查到」，避免出现空结果。
 * 空库返回空数组而不是报错，界面据此隐藏历史入口。
 *
 * @param limitDays 最多返回的日期数；负数或非整数会被收敛为 0
 */
export async function getRanksDates(limitDays = 90): Promise<string[]> {
  const database = await ensureSchema();
  const limit = Number.isFinite(limitDays) ? Math.max(0, Math.trunc(limitDays)) : 0;
  const rows = await database.all<{ date: string }>(
    'SELECT DISTINCT date FROM ranks ORDER BY date DESC LIMIT ?',
    [limit],
  );
  return rows.map((row) => row.date);
}

/**
 * 批量读取仓库基础信息。
 *
 * 历史榜单只存了名次与当日数值，描述/语言/topics 等元数据需要回 `repos` 表补齐。
 * 这里复用 `chunkValues` 分批查询：D1 单条语句有绑定参数上限，
 * 一次传入上百个 full_name 会越界；分批后查询次数从 O(N) 降到 O(N / 90)。
 *
 * @returns 与输入顺序无关的仓库记录数组；不存在的仓库不会出现在结果中
 */
export async function getRepos(fullNames: string[]): Promise<RepoRecord[]> {
  const result: RepoRecord[] = [];
  const unique = Array.from(new Set(fullNames.filter((name) => name.length > 0)));
  if (unique.length === 0) return result;

  const database = await ensureSchema();
  for (const chunk of chunkValues(unique)) {
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = await database.all<RepoRow>(
      `SELECT full_name, owner, name, description, language, stars, forks, issues,
              created_at, pushed_at, license, topics
       FROM repos WHERE full_name IN (${placeholders})`,
      chunk,
    );
    for (const row of rows) result.push(mapRepoRow(row));
  }
  return result;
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

/**
 * 过期缓存的保留时长（毫秒）。
 *
 * 为什么不是「一过期就删」：`withCache` 在上游失败时会读取过期条目做 stale 降级，
 * 立刻删掉等于把最近一次的可用数据也丢了；保留 7 天既能兜住上游长时间故障，
 * 又不会让表无限增长。
 */
const CACHE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 清理很久以前就过期的缓存行。
 *
 * 背景：http_cache 只增不减，而每个隔离环境的 TTL 是固定的，
 * 日积月累后表会越滚越大（D1 按行读取计费）。清理动作放在 Cron 快照流程里，
 * 一天一次足够；重复执行是幂等的。
 *
 * @param retentionMs 过期后仍保留的时长，默认 7 天
 */
export async function pruneHttpCache(retentionMs: number = CACHE_RETENTION_MS): Promise<void> {
  const database = await ensureSchema();
  const cutoff = new Date(Date.now() - retentionMs).toISOString();
  await database.run('DELETE FROM http_cache WHERE expires_at < ?', [cutoff]);
}

/** 健康检查需要的库内统计 */
export interface DbStats {
  repos: number;
  snapshots: number;
  ranks: number;
  /** 仍在 TTL 内的缓存条目数 */
  cacheLive: number;
  /** 已过期但仍在保留期内的缓存条目数（长期偏高说明清理没跑） */
  cacheExpired: number;
  /** 最近一次快照日期（UTC，YYYY-MM-DD）；从未快照时为 null */
  lastSnapshotDate: string | null;
}

/**
 * 一次查询取回健康检查所需的全部统计。
 *
 * 用标量子查询拼成单条 SQL：Workers 里每次 D1 往返都是真实网络跳，
 * 拆成 5 条语句会让健康检查慢上一个量级。
 */
export async function getDbStats(): Promise<DbStats> {
  const database = await ensureSchema();
  const now = new Date().toISOString();
  const row = await database.first<{
    repos: number;
    snapshots: number;
    ranks: number;
    cache_live: number;
    cache_expired: number;
    last_snapshot_date: string | null;
  }>(
    `SELECT
       (SELECT COUNT(*) FROM repos)                        AS repos,
       (SELECT COUNT(*) FROM snapshots)                    AS snapshots,
       (SELECT COUNT(*) FROM ranks)                        AS ranks,
       (SELECT COUNT(*) FROM http_cache WHERE expires_at >= ?) AS cache_live,
       (SELECT COUNT(*) FROM http_cache WHERE expires_at <  ?) AS cache_expired,
       (SELECT MAX(date) FROM snapshots)                   AS last_snapshot_date`,
    [now, now],
  );

  return {
    repos: row?.repos ?? 0,
    snapshots: row?.snapshots ?? 0,
    ranks: row?.ranks ?? 0,
    cacheLive: row?.cache_live ?? 0,
    cacheExpired: row?.cache_expired ?? 0,
    lastSnapshotDate: row?.last_snapshot_date ?? null,
  };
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
