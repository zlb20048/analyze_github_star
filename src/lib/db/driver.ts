/**
 * 数据库驱动抽象层。
 *
 * 为什么需要这一层：项目原本直连 better-sqlite3（原生模块 + 本地文件），
 * 但 Cloudflare Workers 只提供 D1 绑定，而且 D1 的 API 是异步的。
 * 把「怎么执行 SQL」抽成接口后，上层 db/index.ts 里的 SQL 文本可以完全复用
 * （D1 与 SQLite 方言一致），只有执行方式不同：
 * - 生产/预览：D1 驱动（见 ./d1.ts）；
 * - 单元测试：better-sqlite3 驱动（见 ./sqlite-driver.ts，仅供测试注入）。
 *
 * 注意：worker 隔离环境里没有跨请求的全局连接，所有函数都必须是异步的，
 * 因此这里不暴露任何同步 API。
 */

/** 一条待执行的语句及其绑定参数 */
export interface DbStatement {
  sql: string;
  /** 位置参数（`?` 占位符，顺序与 SQL 中出现顺序一致） */
  params?: unknown[];
}

/** 数据库驱动：只暴露本项目实际用到的四种能力 */
export interface DbDriver {
  /** 查询全部行 */
  all<T>(sql: string, params?: unknown[]): Promise<T[]>;
  /** 查询首行；无结果返回 null */
  first<T>(sql: string, params?: unknown[]): Promise<T | null>;
  /** 执行写入语句并忽略返回 */
  run(sql: string, params?: unknown[]): Promise<void>;
  /** 在一个事务里批量执行（D1 的 batch 本身具原子性） */
  batch(statements: DbStatement[]): Promise<void>;
}

/**
 * 建表 SQL（逗号分隔的完整语句串，仅作为 `SCHEMA_STATEMENTS` 的书写载体）。
 *
 * 放在代码里而不是单独的 .sql 文件，是为了让首次请求自动建表：
 * D1 没有「本地文件」概念，部署后第一次访问时必须能自举出完整表结构。
 * 全部使用 IF NOT EXISTS，因此每次隔离环境冷启动都可以安全重放。
 */
export const SCHEMA_SQL = `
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

  CREATE TABLE IF NOT EXISTS delta_ranks (
    date      TEXT NOT NULL,
    window    TEXT NOT NULL,
    full_name TEXT NOT NULL,
    delta     INTEGER NOT NULL,
    stars     INTEGER NOT NULL,
    PRIMARY KEY (date, window, full_name)
  );

  CREATE TABLE IF NOT EXISTS universe_members (
    full_name      TEXT PRIMARY KEY,
    last_seen_date TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_http_cache_expires ON http_cache(expires_at);

  CREATE INDEX IF NOT EXISTS idx_delta_ranks_date_window ON delta_ranks(date, window);
`;

/**
 * 逐条建表语句。
 *
 * 为什么不直接把整串交给某个 `exec()`：D1 的 `exec()` 按行切分执行，
 * 遇到跨行的建表语句会报 `incomplete input`（本项目在本地 D1 上实测踩到过）。
 * 拆成单条后走 `batch()`，既兼容 D1 也兼容测试用的 SQLite 驱动。
 */
export const SCHEMA_STATEMENTS: string[] = SCHEMA_SQL.split(';')
  .map((statement) => statement.trim())
  .filter(Boolean);

/** 单条 SQL 的绑定参数上限（D1 限制为 100，留出余量） */
const MAX_PARAMS_PER_QUERY = 90;
/** 单个 batch 包含的语句上限，避免触及单次调用可执行的查询数配额 */
const MAX_STATEMENTS_PER_BATCH = 50;

let driver: DbDriver | null = null;
let schemaReady: Promise<void> | null = null;

/**
 * 注入/重置驱动。
 *
 * 生产代码不调用它；这是给单测用的入口——测试注入基于 better-sqlite3 的驱动后，
 * 就能用真实 SQLite 验证 ON CONFLICT / COALESCE 这类纯 SQL 语义。
 */
export function setDbDriver(next: DbDriver | null): void {
  driver = next;
  schemaReady = null;
}

/**
 * 取得（必要时创建）驱动。
 *
 * 默认按需动态加载 D1 驱动：只有真正执行 SQL 时才会触碰 @opennextjs/cloudflare，
 * 这样单测注入 SQLite 驱动时完全不会加载 Cloudflare 相关代码。
 */
export async function getDbDriver(): Promise<DbDriver> {
  if (driver) return driver;
  const { createD1Driver } = await import('./d1');
  driver = await createD1Driver();
  return driver;
}

/**
 * 取得驱动并确保表结构已建立。
 *
 * 建表每个隔离环境只跑一次（模块级 Promise 缓存）；失败时清空缓存，
 * 让下一次请求重试而不是把错误永久固化在实例上。
 */
export async function ensureSchema(): Promise<DbDriver> {
  const current = await getDbDriver();
  if (!schemaReady) {
    const statements = SCHEMA_STATEMENTS.map((sql) => ({ sql }));
    schemaReady = current.batch(statements).catch((error: unknown) => {
      schemaReady = null;
      throw error;
    });
  }
  await schemaReady;
  return current;
}

/**
 * 分批执行写入语句。
 *
 * 分块的原因有两个：D1 单次调用可执行的查询数与单条语句的参数数量都有上限，
 * 而一次快照可能产生上百条语句（repos 100 行 + 每个仓库两条快照语句）。
 * 每块内部交给驱动的 batch（原子），块之间不保证原子——快照本身是幂等覆盖语义，
 * 部分成功后再跑一次即可收敛，不会产生脏数据。
 */
export async function runBatched(database: DbDriver, statements: DbStatement[]): Promise<void> {
  for (let index = 0; index < statements.length; index += MAX_STATEMENTS_PER_BATCH) {
    const chunk = statements.slice(index, index + MAX_STATEMENTS_PER_BATCH);
    await database.batch(chunk);
  }
}

/**
 * 生成 `IN (?, ?, ...)` 占位符列表，并按参数上限切分输入。
 * 例：90 个名字会得到 [names.slice(0,90)]，91 个则切成两块。
 */
export function chunkValues<T>(values: T[]): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += MAX_PARAMS_PER_QUERY) {
    chunks.push(values.slice(index, index + MAX_PARAMS_PER_QUERY));
  }
  return chunks;
}
