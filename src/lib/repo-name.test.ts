import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  InvalidRepoFullNameError,
  MAX_OWNER_LENGTH,
  MAX_REPO_NAME_LENGTH,
  encodeRepoFullNamePath,
  isValidRepoFullName,
  parseRepoFullName,
} from './repo-name';

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * 仓库全名校验与路径编码单测（P2-2）。
 *
 * 覆盖合法边界（含 GitHub 真实存在的 `.github` 等点开头仓库名）、`.`/`..` 点段拒绝、
 * owner 用户名规则收紧、name 宽松字符集、owner/name 长度上限与逐段编码；
 * 非法全名用于在触达数据库/上游前返回 400 或抛出专用错误。
 */

describe('isValidRepoFullName', () => {
  it('接受常见及长度边界的合法 owner/name', () => {
    expect(isValidRepoFullName('octocat/hello-world')).toBe(true);
    expect(isValidRepoFullName('a/b')).toBe(true);
    expect(isValidRepoFullName('vercel/next.js')).toBe(true);
    expect(isValidRepoFullName('A-b1/X.y_z-2')).toBe(true);
    expect(isValidRepoFullName(`${'a'.repeat(MAX_OWNER_LENGTH)}/repo`)).toBe(true);
    expect(isValidRepoFullName(`owner/${'b'.repeat(MAX_REPO_NAME_LENGTH)}`)).toBe(true);
  });

  it('接受点开头、点/连字符/下划线组合的合法仓库名（如 github/.github）', () => {
    expect(isValidRepoFullName('github/.github')).toBe(true);
    expect(isValidRepoFullName('owner/.hidden')).toBe(true);
    expect(isValidRepoFullName('owner/..hidden')).toBe(true);
    expect(isValidRepoFullName('owner/repo-')).toBe(true);
    expect(isValidRepoFullName('owner/-repo')).toBe(true);
    expect(isValidRepoFullName('owner/repo.')).toBe(true);
    expect(isValidRepoFullName('owner/_repo')).toBe(true);
  });

  it('拒绝点段、空段、段数不对与空白', () => {
    const invalid = [
      '',
      'owner',
      'owner/',
      '/repo',
      'a/b/c',
      './repo',
      '../repo',
      'owner/.',
      'owner/..',
      ' owner/repo',
      'owner/repo ',
      'owner /repo',
    ];
    for (const name of invalid) {
      expect(isValidRepoFullName(name), name).toBe(false);
    }
  });

  it('拒绝非法 owner（点/下划线/首尾连字符）与含非法字符的段', () => {
    const invalid = [
      '.hidden/repo',
      '_owner/repo',
      'owner_/repo',
      '-owner/repo',
      'owner-/repo',
      'own@er/repo',
      'owner/re po',
      'owner/repo%2f',
      'owner/repo?x=1',
      'owner/repo#hash',
      'owner/repo/',
    ];
    for (const name of invalid) {
      expect(isValidRepoFullName(name), name).toBe(false);
    }
  });

  it('超过 GitHub 长度上限时拒绝', () => {
    expect(isValidRepoFullName(`${'a'.repeat(MAX_OWNER_LENGTH + 1)}/repo`)).toBe(false);
    expect(isValidRepoFullName(`owner/${'b'.repeat(MAX_REPO_NAME_LENGTH + 1)}`)).toBe(false);
  });
});

describe('parseRepoFullName', () => {
  it('合法全名返回两段，非法返回 null', () => {
    expect(parseRepoFullName('Vercel/next.js')).toEqual({ owner: 'Vercel', name: 'next.js' });
    expect(parseRepoFullName('github/.github')).toEqual({ owner: 'github', name: '.github' });
    expect(parseRepoFullName('../etc')).toBeNull();
    expect(parseRepoFullName('a/b/c')).toBeNull();
    // 运行期非字符串输入也不能抛错（边界防护）
    expect(parseRepoFullName(null as unknown as string)).toBeNull();
  });
});

describe('encodeRepoFullNamePath', () => {
  it('合法全名逐段编码后拼接', () => {
    expect(encodeRepoFullNamePath('octocat/hello-world')).toBe('octocat/hello-world');
    expect(encodeRepoFullNamePath('ab-c1/c_d-e')).toBe('ab-c1/c_d-e');
    expect(encodeRepoFullNamePath('github/.github')).toBe('github/.github');
  });

  it('非法全名返回 null，不产生上游路径', () => {
    expect(encodeRepoFullNamePath('../repo')).toBeNull();
    expect(encodeRepoFullNamePath('owner/..')).toBeNull();
    expect(encodeRepoFullNamePath('owner/.')).toBeNull();
    expect(encodeRepoFullNamePath('owner/repo?x')).toBeNull();
  });

  it('逐段调用 encodeURIComponent，而不是对完整全名做一次编码', () => {
    const spy = vi.fn((value: string) => `enc(${value})`);
    vi.stubGlobal('encodeURIComponent', spy);

    expect(encodeRepoFullNamePath('Owner/.github')).toBe('enc(Owner)/enc(.github)');
    expect(spy.mock.calls.map(([value]) => value)).toEqual(['Owner', '.github']);
  });

  it('非法错误类型带可识别的 name 与全名', () => {
    const error = new InvalidRepoFullNameError('../x');
    expect(error.name).toBe('InvalidRepoFullNameError');
    expect(error.message).toContain('../x');
  });
});
