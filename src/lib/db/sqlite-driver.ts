/**
 * 基于 better-sqlite3 的驱动，**仅供单元测试使用**。
 *
 * 为什么保留原生 SQLite：db 层最需要回归保护的是 ON CONFLICT + COALESCE/CASE 这类
 * 纯 SQL 语义，mock 掉数据库等于把要测的东西测没了。这里用真实 SQLite（内存库）
 * 跑同一份 SQL，语义与 D1（同为 SQLite 方言）一致，且不需要启动 workerd。
 *
 * 生产代码不 import 本文件，因此 better-sqlite3 只作为 devDependency 存在，
 * Worker 构建产物里不会出现原生模块。
 */

import Database from 'better-sqlite3';
import type { DbDriver, DbStatement } from './driver';

/** 把 better-sqlite3 的同步 API 包装成驱动接口（异步壳，同步实现） */
class SqliteDriver implements DbDriver {
  constructor(private readonly db: Database.Database) {}


  async all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.db.prepare(sql).all(...params) as T[];
  }

  async first<T>(sql: string, params: unknown[] = []): Promise<T | null> {
    const row = this.db.prepare(sql).get(...params);
    return (row as T | undefined) ?? null;
  }

  async run(sql: string, params: unknown[] = []): Promise<void> {
    this.db.prepare(sql).run(...params);
  }

  async batch(statements: DbStatement[]): Promise<void> {
    if (statements.length === 0) return;
    // 与 D1 的 batch 对齐：整批在同一个事务里执行
    const tx = this.db.transaction((items: DbStatement[]) => {
      for (const item of items) {
        this.db.prepare(item.sql).run(...(item.params ?? []));
      }
    });
    tx(statements);
  }

  /** 关闭连接（测试收尾用） */
  close(): void {
    this.db.close();
  }
}

/**
 * 创建一个 SQLite 驱动实例。
 * @param filename `:memory:` 表示内存库；传文件路径则落盘（便于跨用例观察）
 */
export function createSqliteDriver(filename = ':memory:'): DbDriver & { close(): void } {
  return new SqliteDriver(new Database(filename));
}
