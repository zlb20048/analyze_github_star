import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { RepoRecord, SnapshotPoint, TimeWindow } from '../types';

/**
 * SQLite 访问层。
 * 采用单例连接 + 惰性建表，数据库文件放在 data/pulse.db（已被 .gitignore 忽略）。
 * 之所以选 SQLite 而不是外部服务，是因为本项目定位为本地单用户仪表盘，零运维即可持久化历史快照。
 */

let db: Database.Database | null = null;

/** 获取（并在首次调用时初始化）数据库连接 */
export function getDb(): Database.Database {
  if (db) return db;

  const dir = path.join(process.cwd(), 'data');
  fs.mkdirSync(dir, { recursive: true });

  db = new Database(path.join(dir, 'pulse.db'));
  // WAL 模式提升并发读性能；开发环境热重载时也不会阻塞读取
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS repos (
      full_name   TEXT PRIMARY KEY,
      owner       TEXT NOT NULL,
      name        TEXT NOT NULL,
      description TEXT,
      language    TEXT,
      stars       INTEGER NOT NULL DEFAULT 0,
      forks       INTEGER NOT NULL DEFAULT 0,
      issues      INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT,
      pushed_at   TEXT,
      license     TEXT,
      topics      TEXT NOT NULL DEFAULT '[]',
      updated_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS snapshots (
      full_name TEXT NOT NULL,
      date      TEXT NOT NULL,
      stars     INTEGER NOT NULL,
      forks     INTEGER NOT NULL,
      issues    INTEGER NOT NULL,
      PRIMARY KEY (full_name, date)
    );

    CREATE TABLE IF NOT EXISTS ranks (
      date      TEXT NOT NULL,
      window    TEXT NOT NULL,
      full_name TEXT NOT NULL,
      rank      INTEGER NOT NULL,
      PRIMARY KEY (date, window, full_name)
    );

    CREATE TABLE IF NOT EXISTS http_cache (
      key        TEXT PRIMARY KEY,
      payload    TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
  `);

  return db;
}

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
 * 批量写入/更新仓库基础信息。
 *
 * @param repos 仓库记录
 * @param options partial=true 时启用「缺失字段不覆盖」语义：
 *   - createdAt/pushedAt/license 为 null 时保留旧值（Trending 永远拿不到这些字段）；
 *   - topics 为 `[]` 时保留旧值（Trending 不解析 topic）；
 *   - issues 为 0 时保留旧值（Trending 不展示 issue 数，0 只是占位）；
 *   - stars/forks/language/description 在快照时总能从页面确定，照常覆盖。
 */
export function upsertRepos(repos: RepoRecord[], options: UpsertReposOptions = {}): void {
  if (repos.length === 0) return;

  // 全量与半量使用不同的 ON CONFLICT 表达式：
  // 全量来自 Search，元数据完整，直接覆盖；半量来自 Trending，只更新可靠字段。
  const conflictClause = options.partial
    ? `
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
      updated_at = excluded.updated_at
    `
    : `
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
      updated_at = excluded.updated_at
    `;

  const stmt = getDb().prepare(`
    INSERT INTO repos (full_name, owner, name, description, language, stars, forks, issues,
                       created_at, pushed_at, license, topics, updated_at)
    VALUES (@fullName, @owner, @name, @description, @language, @stars, @forks, @issues,
            @createdAt, @pushedAt, @license, @topics, @updatedAt)
    ON CONFLICT(full_name) DO UPDATE SET${conflictClause}
  `);

  const now = new Date().toISOString();
  const tx = getDb().transaction((rows: RepoRecord[]) => {
    for (const repo of rows) {
      stmt.run({
        fullName: repo.fullName,
        owner: repo.owner,
        name: repo.name,
        description: repo.description,
        language: repo.language,
        stars: repo.stars,
        forks: repo.forks,
        issues: repo.issues,
        createdAt: repo.createdAt,
        pushedAt: repo.pushedAt,
        license: repo.license,
        topics: JSON.stringify(repo.topics),
        updatedAt: now,
      });
    }
  });
  tx(repos);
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

/**
 * 读取单个仓库的基础信息；不存在时返回 null。
 * 详情接口优先使用本地数据，因此断网时仍能展示已知仓库；
 * topics 历史上可能被写坏，解析失败时降级为空数组而不是让接口 500。
 */
export function getRepo(fullName: string): RepoRecord | null {
  const row = getDb()
    .prepare(
      `SELECT full_name, owner, name, description, language, stars, forks, issues,
              created_at, pushed_at, license, topics
       FROM repos WHERE full_name = ?`,
    )
    .get(fullName) as RepoRow | undefined;
  if (!row) return null;

  let topics: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.topics);
    if (Array.isArray(parsed)) {
      topics = parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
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
 * 记录某天的快照与榜单名次。
 * 同一天重复调用是幂等的（覆盖），符合「每日一条」的快照语义。
 */
export function recordSnapshots(
  date: string,
  window: TimeWindow,
  entries: Array<{ fullName: string; stars: number; forks: number; issues: number; rank: number }>,
): void {
  if (entries.length === 0) return;
  const database = getDb();
  const snap = database.prepare(`
    INSERT INTO snapshots (full_name, date, stars, forks, issues)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(full_name, date) DO UPDATE SET
      stars = excluded.stars,
      forks = excluded.forks,
      issues = excluded.issues
  `);
  const rankStmt = database.prepare(`
    INSERT INTO ranks (date, window, full_name, rank)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(date, window, full_name) DO UPDATE SET rank = excluded.rank
  `);

  const tx = database.transaction(() => {
    for (const e of entries) {
      snap.run(e.fullName, date, e.stars, e.forks, e.issues);
      rankStmt.run(date, window, e.fullName, e.rank);
    }
  });
  tx();
}

/** 读取单个仓库在指定日期的快照；没有则返回 null */
export function getSnapshotAt(fullName: string, date: string): SnapshotPoint | null {
  const row = getDb()
    .prepare('SELECT date, stars, forks, issues FROM snapshots WHERE full_name = ? AND date = ?')
    .get(fullName, date) as SnapshotPoint | undefined;
  return row ?? null;
}

/** 读取仓库最近 N 天的快照，按日期升序；缺失日期不会补零 */
export function getSnapshotHistory(fullName: string, days: number): SnapshotPoint[] {
  const from = new Date();
  from.setUTCDate(from.getUTCDate() - days);
  const fromDate = from.toISOString().slice(0, 10);
  return getDb()
    .prepare(
      `SELECT date, stars, forks, issues FROM snapshots
       WHERE full_name = ? AND date >= ? ORDER BY date ASC`,
    )
    .all(fullName, fromDate) as SnapshotPoint[];
}

/** 读取所有快照中出现过的最早日期，用于计算 coverageDays */
export function getEarliestSnapshotDate(): string | null {
  const row = getDb().prepare('SELECT MIN(date) AS d FROM snapshots').get() as { d: string | null };
  return row?.d ?? null;
}

/** 读取某仓库在指定日期与窗口下的名次 */
export function getRankAt(fullName: string, window: string, date: string): number | null {
  const row = getDb()
    .prepare('SELECT rank FROM ranks WHERE full_name = ? AND window = ? AND date = ?')
    .get(fullName, window, date) as { rank: number } | undefined;
  return row?.rank ?? null;
}

/** 读取缓存的原始 JSON；过期与否由调用方判断 */
export function readHttpCache(key: string): { payload: unknown; fetchedAt: string; expiresAt: string } | null {
  const row = getDb()
    .prepare('SELECT payload, fetched_at, expires_at FROM http_cache WHERE key = ?')
    .get(key) as { payload: string; fetched_at: string; expires_at: string } | undefined;
  if (!row) return null;
  try {
    return { payload: JSON.parse(row.payload), fetchedAt: row.fetched_at, expiresAt: row.expires_at };
  } catch {
    // 缓存内容损坏时视为未命中，避免污染整条链路
    return null;
  }
}

/** 写入/覆盖缓存条目 */
export function writeHttpCache(key: string, payload: unknown, ttlMs: number): void {
  const now = new Date();
  const expires = new Date(now.getTime() + ttlMs);
  getDb()
    .prepare(
      `INSERT INTO http_cache (key, payload, fetched_at, expires_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         payload = excluded.payload,
         fetched_at = excluded.fetched_at,
         expires_at = excluded.expires_at`,
    )
    .run(key, JSON.stringify(payload), now.toISOString(), expires.toISOString());
}
