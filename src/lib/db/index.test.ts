import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RepoRecord } from '../types';
import { getRepo, upsertRepos } from './index';

/**
 * db 层单测（真实 SQLite，不 mock）。
 *
 * 之所以不像 service.test.ts 那样 mock 掉数据库，是因为这里要验证的正是
 * `ON CONFLICT ... DO UPDATE SET` 的 COALESCE/CASE 行为本身（P0-1），
 * mock 掉反而测不到 bug。写入目录指向临时目录，避免污染/依赖真实的 data/pulse.db。
 */

let originalCwd: string;
let tmpDir: string;

beforeAll(() => {
  originalCwd = process.cwd();
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'pulse-db-test-'));
  // getDb() 内部用 path.join(process.cwd(), 'data') 定位数据库文件，
  // 切到临时目录后首次调用才会在这里建库，不影响其它测试文件。
  process.chdir(tmpDir);
});

afterAll(() => {
  process.chdir(originalCwd);
  rmSync(tmpDir, { recursive: true, force: true });
});

/** 构造一条「元数据完整」的仓库记录，模拟 Search 来源 */
function makeFullRepo(overrides: Partial<RepoRecord> = {}): RepoRecord {
  return {
    fullName: 'octocat/hello-world',
    owner: 'octocat',
    name: 'hello-world',
    description: 'desc',
    language: 'TypeScript',
    stars: 100,
    forks: 10,
    issues: 5,
    createdAt: '2020-01-01T00:00:00Z',
    pushedAt: '2024-01-01T00:00:00Z',
    license: 'MIT',
    topics: ['foo', 'bar'],
    url: 'https://github.com/octocat/hello-world',
    avatarUrl: 'https://github.com/octocat.png?size=64',
    ...overrides,
  };
}

/** 构造一条「Trending 占位元数据」的仓库记录 */
function makeTrendingRepo(overrides: Partial<RepoRecord> = {}): RepoRecord {
  return makeFullRepo({
    createdAt: null,
    pushedAt: null,
    license: null,
    topics: [],
    issues: 0,
    ...overrides,
  });
}

describe('upsertRepos partial 语义 (P0-1)', () => {
  it('partial=true 时，Trending 的占位值不会覆盖已有的真实元数据，可确定字段照常覆盖', () => {
    upsertRepos([makeFullRepo({ fullName: 'octocat/a' })]);
    upsertRepos(
      [makeTrendingRepo({ fullName: 'octocat/a', stars: 150, forks: 20, language: 'Go', description: '新描述' })],
      { partial: true },
    );

    const row = getRepo('octocat/a');
    expect(row?.createdAt).toBe('2020-01-01T00:00:00Z');
    expect(row?.pushedAt).toBe('2024-01-01T00:00:00Z');
    expect(row?.license).toBe('MIT');
    expect(row?.topics).toEqual(['foo', 'bar']);
    expect(row?.issues).toBe(5);
    // stars/forks/language/description 任何时候都能从页面确定，应当照常覆盖
    expect(row?.stars).toBe(150);
    expect(row?.forks).toBe(20);
    expect(row?.language).toBe('Go');
    expect(row?.description).toBe('新描述');
  });

  it('partial=true 时，真正的新值仍能覆盖旧的占位值（不是永久锁死）', () => {
    upsertRepos([makeTrendingRepo({ fullName: 'octocat/b' })], { partial: true });
    upsertRepos(
      [
        makeTrendingRepo({
          fullName: 'octocat/b',
          createdAt: '2021-05-05T00:00:00Z',
          license: 'Apache-2.0',
          topics: ['x'],
          issues: 9,
        }),
      ],
      { partial: true },
    );

    const row = getRepo('octocat/b');
    expect(row?.createdAt).toBe('2021-05-05T00:00:00Z');
    expect(row?.license).toBe('Apache-2.0');
    expect(row?.topics).toEqual(['x']);
    expect(row?.issues).toBe(9);
  });

  it('不传 options（默认全量）时整行覆盖，包括占位值 —— 回归验证 Search 全量写入路径未被破坏', () => {
    upsertRepos([makeFullRepo({ fullName: 'octocat/c' })]);
    upsertRepos([makeTrendingRepo({ fullName: 'octocat/c' })]);

    const row = getRepo('octocat/c');
    expect(row?.createdAt).toBeNull();
    expect(row?.topics).toEqual([]);
    expect(row?.issues).toBe(0);
  });

  it('首次写入（无旧行）时 partial=true 也能正常落盘为占位值', () => {
    upsertRepos([makeTrendingRepo({ fullName: 'octocat/d' })], { partial: true });
    const row = getRepo('octocat/d');
    expect(row?.createdAt).toBeNull();
    expect(row?.topics).toEqual([]);
    expect(row?.stars).toBe(100);
  });
});
