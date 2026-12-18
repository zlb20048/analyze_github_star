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
 * 六条表（repos / snapshots / ranks / http_cache / delta_ranks / universe_members）的 SQL 与本地 SQLite 版本完全一致，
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
 *   issues 为 0 时保留旧值（那只是占位）；description/language 为空串或 NULL
 *   时同样保留旧值（P2-4：Trending 页面偶尔缺描述/语言，不能擦掉 Search 的真实值）。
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
      description = COALESCE(NULLIF(excluded.description, ''), repos.description),
      language = COALESCE(NULLIF(excluded.language, ''), repos.language),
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
 *   - description/language 为 null 或空串时保留旧值（页面缺失不擦除真实元数据）；
 *   - stars/forks 在快照时总能从页面确定，照常覆盖。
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
 *
 * 幂等语义分两张表：
 * - `ranks` 是某一 `(date, window)` 的完整榜单：重跑时必须先删除同日同窗口的旧行再写入，
 *   否则候选池缩小后上一轮的多余名次会残留，污染历史视图与 `rankDelta`；
 *   本次为空榜单时同样删除旧行，保证「空结果」也是可信的当日事实。
 * - `snapshots` 按 `(full_name, date)` upsert 覆盖，**不随重跑删除**：它是跨窗口共享的
 *   当日事实，`computeDelta`、追踪池预计算和历史榜单 join 都依赖它，删除会破坏其他
 *   窗口与后续日期的差值基准。
 *
 * 原子性评估与失败窗口（P1-2 复核）：
 * - 单次快照最多 100 仓 = 1 条 DELETE + 200 条 INSERT，超过 `runBatched` 的单批 50
 *   条上限，只能在多个 batch 中执行；D1 的 `batch()` 只在单批内原子，跨批不是事务。
 * - 改用「先写临时表再切换」同样需要多条 DDL/DML，且 D1 下没有带来真正的原子切换，
 *   反而增加二阶段清理复杂度，因此不采用。
 * - 已知失败窗口：若中途某批失败，DELETE 与前面已执行的 INSERT 已生效，`ranks` 会停在
 *   部分名次（可能同时存在旧榜被清掉但新榜不完整），`snapshots` 也只有部分仓库被写入。
 *   由于本函数整体是幂等的（重跑会再次 DELETE 并 upsert 全部行），同一天重试即可收敛；
 *   失败到重试之间历史视图与 `rankDelta` 可能读到不完整的当日名次，这是已知取舍。
 */
export async function recordSnapshots(
  date: string,
  window: TimeWindow,
  entries: Array<{ fullName: string; stars: number; forks: number; issues: number; rank: number }>,
): Promise<void> {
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

  // 删除与插入放进同一次 runBatched，删除必须是第一条语句；同一批块内由驱动事务保证原子。
  const statements: DbStatement[] = [
    { sql: 'DELETE FROM ranks WHERE date = ? AND window = ?', params: [date, window] },
  ];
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

/**
 * 写路径自动清理过期 http_cache 的最小间隔（毫秒）。
 * 1 小时一次足以限制表增长，又不会让每次缓存写入都多打一条 D1 DELETE；
 * 真正的每日兜底仍由 Cron `prune=1` 负责。
 */
const AUTO_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
/** 上一次自动清理的时间戳；0 表示当前 isolate 从未执行过 */
let lastAutoPruneAt = 0;

/** 重置自动清理节流状态（仅供单测验证写路径自动淘汰，避免用例受执行顺序影响） */
export function resetHttpCachePruneThrottle(): void {
  lastAutoPruneAt = 0;
}

/**
 * 按节流间隔自动清理过期超过保留期的缓存行。
 *
 * 失败只告警：缓存清理是维护动作，不能因为 DELETE 失败让本次缓存写入或上游结果失败。
 */
async function maybeAutoPruneHttpCache(nowMs: number): Promise<void> {
  if (nowMs - lastAutoPruneAt < AUTO_PRUNE_INTERVAL_MS) return;
  lastAutoPruneAt = nowMs;
  try {
    await pruneHttpCache();
  } catch (error) {
    console.warn('[db] 自动清理过期 http_cache 失败：', error);
  }
}

/** 写入/覆盖缓存条目；成功后按小时节流顺带清理保留期外的过期行 */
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
  // 写路径兜底清理：本地开发不跑 Cron 时也能让过期缓存不再无限累积（P1-6b）
  await maybeAutoPruneHttpCache(now.getTime());
}

/**
 * 只写快照、不写名次。
 *
 * 追踪池不是任何一个榜单窗口的名次来源，若复用 recordSnapshots 就必须伪造一个
 * window，会把上千条无意义的 ranks 行写进表里并污染历史日期选择。这里单独提供
 * snapshots-only 的写入路径，同一天重复写入仍按主键幂等覆盖。
 */
export async function recordUniverseSnapshots(
  date: string,
  entries: Array<{ fullName: string; stars: number; forks: number; issues: number }>,
): Promise<void> {
  if (entries.length === 0) return;
  const database = await ensureSchema();
  const sql = `
    INSERT INTO snapshots (full_name, date, stars, forks, issues)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(full_name, date) DO UPDATE SET
      stars = excluded.stars,
      forks = excluded.forks,
      issues = excluded.issues
  `;
  await runBatched(
    database,
    entries.map((entry) => ({
      sql,
      params: [entry.fullName, date, entry.stars, entry.forks, entry.issues],
    })),
  );
}

/** 预计算增量榜的一行；window 由调用方（查询函数）限定 */
export interface DeltaRankRow {
  fullName: string;
  delta: number;
  stars: number;
}

/**
 * 覆盖某个 `(date, window)` 的预计算榜单。
 *
 * 先删后写而不是逐行 upsert：同一窗口的榜单可能整体缩短（例如部分仓库跌出前 200），
 * 只做 upsert 会留下上一轮的多余行，导致榜单越算越长。删除与插入放进同一个
 * runBatched 语句序列，单块内部由驱动的事务保证原子，重跑同一天可以安全覆盖。
 *
 * 原子性评估与失败窗口（P2-5）：
 * - 最多 1 条 DELETE + 200 条 INSERT 超过单批 50 条上限，D1 的 batch 只在单批内原子，
 *   跨批不是事务；改为临时表切换同样需要多条 DDL/DML 且无法提供真正原子切换，
 *   因此保留分块执行；
 * - 已知失败窗口：若中途某批失败，DELETE 与前面批次已生效，该 `(date, window)` 会
 *   暂时缺失或只含部分新行；上层（refreshUniverse）在**任一窗口**失败时都不写刷新
 *   标记（含部分窗口失败），同日后续触发重新抓取并再次先删后写即可完整收敛。
 */
export async function replaceDeltaRanks(
  date: string,
  window: string,
  rows: DeltaRankRow[],
): Promise<void> {
  const database = await ensureSchema();
  const statements: DbStatement[] = [
    { sql: 'DELETE FROM delta_ranks WHERE date = ? AND window = ?', params: [date, window] },
  ];
  const insertSql = `
    INSERT INTO delta_ranks (date, window, full_name, delta, stars)
    VALUES (?, ?, ?, ?, ?)
  `;
  for (const row of rows) {
    statements.push({
      sql: insertSql,
      params: [date, window, row.fullName, row.delta, row.stars],
    });
  }
  try {
    await runBatched(database, statements);
  } catch (error) {
    // 记录足够定位的参数后原样抛出：调用方需要知道本窗口失败以便决定是否写刷新标记
    console.error(
      `[db] 写入预计算增量榜失败（date=${date}, window=${window}, rows=${rows.length}）：`,
      error,
    );
    throw error;
  }
}

/**
 * 读取某窗口最新一天的预计算增量榜。
 *
 * 使用 MAX(date) 而不是「今天」：刷新失败时表里保留的是上一次成功的结果，
 * 调用方（service）再按新鲜度决定是否合并，读表本身不制造「今天有数据」的假象。
 *
 * @returns date 为 null 表示该窗口从未预计算过；rows 已按 delta 降序、全名升序
 */
export async function getLatestDeltaRanks(
  window: string,
  limit: number,
): Promise<{ date: string | null; rows: DeltaRankRow[] }> {
  const database = await ensureSchema();
  const maxRow = await database.first<{ date: string | null }>(
    'SELECT MAX(date) AS date FROM delta_ranks WHERE window = ?',
    [window],
  );
  const latestDate = maxRow?.date ?? null;
  if (!latestDate) return { date: null, rows: [] };

  const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0;
  const rows = await database.all<{ full_name: string; delta: number; stars: number }>(
    `SELECT full_name, delta, stars FROM delta_ranks
     WHERE window = ? AND date = ?
     ORDER BY delta DESC, full_name ASC
     LIMIT ?`,
    [window, latestDate, safeLimit],
  );
  return {
    date: latestDate,
    rows: rows.map((row) => ({ fullName: row.full_name, delta: row.delta, stars: row.stars })),
  };
}

/** 把 YYYY-MM-DD 往前/后平移指定天数（UTC），用于计算保留期与窗口边界 */
function shiftDate(date: string, days: number): string {
  const parsed = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return date;
  return new Date(parsed + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * 按窗口语义预计算追踪池的 star 增量。
 *
 * 与 `computeDelta` 的「覆盖窗口」判据保持一致：
 * - 基准快照取窗口起点之后最早的一天（窗口天数按 `windowDays`）；
 * - 基准日必须早于今天，且不晚于 `今天 - (windowDays - 1)`，
 *   即至少覆盖一个完整窗口，否则不产生增量。
 *
 * 只返回正增量：跌榜不是榜单要回答的问题，也会让「热门」语义反转。
 * 结果按 delta 降序、全名升序截断，保证同一份数据每次重算顺序稳定。
 *
 * @param date 计算基准日（通常为 UTC 今天）
 * @param window 窗口名；仅用于调用方语义对齐，SQL 通过 windowDays 表达
 * @param windowDays 窗口天数（daily=1、weekly=7、monthly=30）
 * @param limit 最多返回的行数
 */
export async function computeUniverseDeltas(
  date: string,
  window: string,
  windowDays: number,
  limit: number,
): Promise<DeltaRankRow[]> {
  void window;
  const database = await ensureSchema();
  const days = Number.isFinite(windowDays) ? Math.max(1, Math.trunc(windowDays)) : 1;
  const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0;
  const fromDate = shiftDate(date, -days);
  const upperDate = shiftDate(date, -(days - 1));

  const rows = await database.all<{ full_name: string; delta: number; stars: number }>(
    `WITH latest AS (
       SELECT full_name, stars, date FROM snapshots s
       WHERE date = (SELECT MAX(date) FROM snapshots WHERE full_name = s.full_name)
     ),
     base AS (
       SELECT full_name, stars, MIN(date) AS date
       FROM snapshots
       WHERE date >= ?
       GROUP BY full_name
     )
     SELECT l.full_name AS full_name, l.stars - b.stars AS delta, l.stars AS stars
     FROM latest l
     JOIN base b ON b.full_name = l.full_name
     WHERE l.date = ?
       AND b.date < l.date
       AND b.date <= ?
       AND l.stars > b.stars
     ORDER BY delta DESC, l.full_name ASC
     LIMIT ?`,
    [fromDate, date, upperDate, safeLimit],
  );

  return rows.map((row) => ({ fullName: row.full_name, delta: row.delta, stars: row.stars }));
}

/**
 * 删除保留期之外的预计算增量榜。
 *
 * D1 驱动不返回受影响行数，因此先 COUNT 再 DELETE；并发写入导致的轻微偏差
 * 只影响日志里的清理条数，不影响删除本身的正确性。
 */
export async function pruneDeltaRanks(retentionDays: number): Promise<number> {
  const database = await ensureSchema();
  const days = Number.isFinite(retentionDays) ? Math.max(0, Math.trunc(retentionDays)) : 0;
  const cutoff = shiftDate(new Date().toISOString().slice(0, 10), -days);
  const row = await database.first<{ count: number }>(
    'SELECT COUNT(*) AS count FROM delta_ranks WHERE date < ?',
    [cutoff],
  );
  await database.run('DELETE FROM delta_ranks WHERE date < ?', [cutoff]);
  return row?.count ?? 0;
}

/**
 * 记录追踪池历史成员及其最近出现日期（P2-6）。
 *
 * 为什么需要成员表：此前清理只传入当日抓取名单，掉出追踪池的仓库其旧快照
 * 永远不会被清理，`snapshots` 会随时间无限膨胀。把成员历史落表后，清理可以
 * 覆盖所有曾在追踪池出现过的仓库，同时用「同日是否存在 ranks 名次」保护候选池快照。
 */
export async function recordUniverseMembers(date: string, fullNames: string[]): Promise<void> {
  const unique = Array.from(new Set(fullNames.filter((name) => name.length > 0)));
  if (unique.length === 0) return;

  const database = await ensureSchema();
  const sql = `
    INSERT INTO universe_members (full_name, last_seen_date)
    VALUES (?, ?)
    ON CONFLICT(full_name) DO UPDATE SET last_seen_date = excluded.last_seen_date
  `;
  await runBatched(
    database,
    unique.map((fullName) => ({ sql, params: [fullName, date] })),
  );
}

/**
 * 删除追踪池历史成员保留期之外的快照（P2-6）。
 *
 * 清理范围来自 `universe_members`（历史成员），不再只覆盖当日抓取名单；
 * 同时排除存在同日 `ranks` 名次的快照行：那说明该仓库当天也进了候选池榜单，
 * 属于历史榜单与增量计算的基础数据，不能被追踪池保留策略误伤。
 *
 * 清理后顺带删除 `last_seen_date` 已超过保留期的成员记录，避免成员表无限增长。
 */
export async function pruneUniverseSnapshots(retentionDays: number): Promise<number> {
  const database = await ensureSchema();
  const days = Number.isFinite(retentionDays) ? Math.max(0, Math.trunc(retentionDays)) : 0;
  const cutoff = shiftDate(new Date().toISOString().slice(0, 10), -days);
  const where = `date < ?
    AND full_name IN (SELECT full_name FROM universe_members)
    AND NOT EXISTS (
      SELECT 1 FROM ranks r
      WHERE r.full_name = snapshots.full_name AND r.date = snapshots.date
    )`;

  const row = await database.first<{ count: number }>(
    `SELECT COUNT(*) AS count FROM snapshots WHERE ${where}`,
    [cutoff],
  );
  await database.run(`DELETE FROM snapshots WHERE ${where}`, [cutoff]);
  // 成员的所有快照都早于 cutoff 时已在上一步删除，可安全移除过期成员记录
  await database.run('DELETE FROM universe_members WHERE last_seen_date < ?', [cutoff]);
  return row?.count ?? 0;
}

/**
 * 追踪池刷新标记在 http_cache 中的键。
 * 前缀 `universe:` 与 Search/Trending 缓存区分开，便于人工排查与清理。
 */
const UNIVERSE_REFRESH_CACHE_KEY = 'universe:refresh:v1';

/**
 * 刷新标记的有效期：100 年。
 *
 * 标记本身按业务日期判断是否同日，不依赖 TTL；使用远期过期时间是为了
 * 避免 `pruneHttpCache` 把它当作过期缓存删掉，导致同一天被重复抓取。
 */
const UNIVERSE_REFRESH_TTL_MS = 100 * 365 * 24 * 60 * 60 * 1000;

/** 追踪池刷新结果的持久化摘要（P2-8：同日去重时原样返回） */
export interface UniverseRefreshSummary {
  ok: boolean;
  requested: number;
  fetched: number;
  pages: number;
  deltaRanks: number;
}

/** 刷新标记内容；旧版本只保存 date，result 为可选以兼容历史数据 */
export interface UniverseRefreshRecord {
  date: string;
  result?: UniverseRefreshSummary;
}

/** 把 unknown 负载安全地收窄为刷新摘要；字段缺失或类型不对时返回 undefined */
function parseUniverseRefreshSummary(value: unknown): UniverseRefreshSummary | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const numericFields = ['requested', 'fetched', 'pages', 'deltaRanks'] as const;
  if (typeof raw.ok !== 'boolean') return undefined;
  for (const field of numericFields) {
    if (typeof raw[field] !== 'number' || !Number.isFinite(raw[field] as number)) return undefined;
  }
  return {
    ok: raw.ok,
    requested: raw.requested as number,
    fetched: raw.fetched as number,
    pages: raw.pages as number,
    deltaRanks: raw.deltaRanks as number,
  };
}

/**
 * 读取最近一次成功刷新追踪池的记录（日期 + 上次摘要）。
 * 从未刷新过或内容损坏时返回 null。
 */
export async function getUniverseRefreshRecord(): Promise<UniverseRefreshRecord | null> {
  const cached = await readHttpCache(UNIVERSE_REFRESH_CACHE_KEY);
  if (!cached) return null;
  const payload = cached.payload as { date?: unknown; result?: unknown } | null;
  if (typeof payload?.date !== 'string') return null;
  return {
    date: payload.date,
    result: parseUniverseRefreshSummary(payload.result),
  };
}

/** 读取最近一次成功刷新追踪池的 UTC 日期；从未刷新过时为 null */
export async function getUniverseRefreshedAt(): Promise<string | null> {
  return (await getUniverseRefreshRecord())?.date ?? null;
}

/**
 * 记录追踪池已成功刷新的 UTC 日期与摘要（同日重复调用幂等覆盖）。
 * 保留只传 date 的调用方式，保持旧测试与旧调用方兼容。
 */
export async function markUniverseRefreshed(
  date: string,
  result?: UniverseRefreshSummary,
): Promise<void> {
  const payload = result ? { date, result } : { date };
  await writeHttpCache(UNIVERSE_REFRESH_CACHE_KEY, payload, UNIVERSE_REFRESH_TTL_MS);
}

/** 健康检查所需的预计算增量榜统计 */
export async function getDeltaRanksStats(): Promise<{ latestDate: string | null; rows: number }> {
  const database = await ensureSchema();
  const row = await database.first<{ latest_date: string | null; row_count: number }>(
    'SELECT MAX(date) AS latest_date, COUNT(*) AS row_count FROM delta_ranks',
  );
  return {
    latestDate: row?.latest_date ?? null,
    rows: row?.row_count ?? 0,
  };
}

/**
 * 批量读取仓库基础信息的语义别名。
 *
 * 追踪池刷新需要按 full_name 列表回读 repos 元数据；复用 getRepos 的分块逻辑，
 * 保留独立命名是为了让调用点表达「这是一次按追踪池名单的读取」，而不是复制 SQL。
 */
export async function getReposByFullNames(fullNames: string[]): Promise<RepoRecord[]> {
  return getRepos(fullNames);
}
