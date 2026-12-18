import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXPOSE_ERROR_DETAIL_ENV,
  createInternalErrorResponse,
  shouldExposeErrorDetail,
} from './api-errors';

/**
 * API 内部错误响应工具单测（P2-1）。
 *
 * 重点验证生产环境绝不回显内部异常 `detail`、响应体携带可关联日志的 `requestId`、
 * 仅显式开发开关开启时才回显 `detail`，以及日志包含标签、请求 ID 与原始异常。
 */

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('shouldExposeErrorDetail', () => {
  it('仅非生产且显式 EXPOSE_ERROR_DETAIL=1 时返回 true', () => {
    expect(shouldExposeErrorDetail({ NODE_ENV: 'development', [EXPOSE_ERROR_DETAIL_ENV]: '1' })).toBe(
      true,
    );
    expect(shouldExposeErrorDetail({ NODE_ENV: 'test', [EXPOSE_ERROR_DETAIL_ENV]: '1' })).toBe(true);
  });

  it('生产环境即使误设开关也不回显', () => {
    expect(shouldExposeErrorDetail({ NODE_ENV: 'production', [EXPOSE_ERROR_DETAIL_ENV]: '1' })).toBe(
      false,
    );
    // Worker 只配置 NEXTJS_ENV=production 时 NODE_ENV 可能未注入，也必须禁止回显
    expect(
      shouldExposeErrorDetail({ NEXTJS_ENV: 'production', [EXPOSE_ERROR_DETAIL_ENV]: '1' }),
    ).toBe(false);
  });

  it('未设置运行时环境、空串或未知值按生产 fail-closed，不回显 detail', () => {
    expect(shouldExposeErrorDetail({ [EXPOSE_ERROR_DETAIL_ENV]: '1' })).toBe(false);
    expect(
      shouldExposeErrorDetail({ NEXTJS_ENV: '', NODE_ENV: '', [EXPOSE_ERROR_DETAIL_ENV]: '1' }),
    ).toBe(false);
    expect(
      shouldExposeErrorDetail({ NEXTJS_ENV: 'staging', [EXPOSE_ERROR_DETAIL_ENV]: '1' }),
    ).toBe(false);
  });

  it('NEXTJS_ENV 与 NODE_ENV 组合中任一为 production 即禁止回显', () => {
    expect(
      shouldExposeErrorDetail({
        NEXTJS_ENV: 'development',
        NODE_ENV: 'production',
        [EXPOSE_ERROR_DETAIL_ENV]: '1',
      }),
    ).toBe(false);
    expect(
      shouldExposeErrorDetail({
        NEXTJS_ENV: 'production',
        NODE_ENV: 'test',
        [EXPOSE_ERROR_DETAIL_ENV]: '1',
      }),
    ).toBe(false);
    expect(
      shouldExposeErrorDetail({
        NEXTJS_ENV: 'development',
        NODE_ENV: 'test',
        [EXPOSE_ERROR_DETAIL_ENV]: '1',
      }),
    ).toBe(true);
  });

  it('未设置开关或值不是 1 时不回显', () => {
    expect(shouldExposeErrorDetail({ NODE_ENV: 'test' })).toBe(false);
    expect(shouldExposeErrorDetail({ NODE_ENV: 'test', [EXPOSE_ERROR_DETAIL_ENV]: '0' })).toBe(false);
    expect(shouldExposeErrorDetail({ NODE_ENV: 'test', [EXPOSE_ERROR_DETAIL_ENV]: 'true' })).toBe(
      false,
    );
  });
});

describe('createInternalErrorResponse', () => {
  it('生产环境返回通用错误与 requestId，不含 detail，并记录服务端日志', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const internal = new Error('D1_ERROR: secret table stacks');

    const response = createInternalErrorResponse({
      tag: 'api/test',
      message: '服务内部错误',
      error: internal,
      env: { NODE_ENV: 'production', [EXPOSE_ERROR_DETAIL_ENV]: '1' },
    });
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(500);
    expect(body.error).toBe('服务内部错误');
    expect(typeof body.requestId).toBe('string');
    expect((body.requestId as string).length).toBeGreaterThan(0);
    expect(body.detail).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('secret table stacks');

    expect(log).toHaveBeenCalledTimes(1);
    const [firstArg, secondArg] = log.mock.calls[0];
    expect(String(firstArg)).toContain('[api/test]');
    expect(String(firstArg)).toContain(`requestId=${body.requestId as string}`);
    expect(secondArg).toBe(internal);
  });

  it('非生产且 EXPOSE_ERROR_DETAIL=1 时回显 detail', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = createInternalErrorResponse({
      tag: 'api/test',
      message: '服务内部错误',
      error: new Error('本地调试细节'),
      env: { NODE_ENV: 'development', [EXPOSE_ERROR_DETAIL_ENV]: '1' },
    });
    const body = (await response.json()) as { detail?: string };

    expect(body.detail).toBe('本地调试细节');
  });

  it('NEXTJS_ENV=production 且 EXPOSE_ERROR_DETAIL=1 时不返回 detail（P2-1/P2-18）', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = createInternalErrorResponse({
      tag: 'api/test',
      message: '服务内部错误',
      error: new Error('D1_ERROR: worker secret'),
      env: { NEXTJS_ENV: 'production', [EXPOSE_ERROR_DETAIL_ENV]: '1' },
    });
    const body = (await response.json()) as Record<string, unknown>;

    expect(body.error).toBe('服务内部错误');
    expect(typeof body.requestId).toBe('string');
    expect(body.detail).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('worker secret');
  });

  it('非 Error 异常也能序列化为 detail；未开开关时不返回', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const withDetail = createInternalErrorResponse({
      tag: 'api/test',
      message: '失败',
      error: 'raw failure',
      env: { NODE_ENV: 'development', [EXPOSE_ERROR_DETAIL_ENV]: '1' },
    });
    expect(((await withDetail.json()) as { detail?: string }).detail).toBe('raw failure');

    const withoutDetail = createInternalErrorResponse({
      tag: 'api/test',
      message: '失败',
      error: 'raw failure',
      env: { NODE_ENV: 'development' },
    });
    expect(((await withoutDetail.json()) as { detail?: string }).detail).toBeUndefined();
  });

  it('支持 503 状态与 extra 公开字段，且 extra 不能覆盖 error/requestId', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = createInternalErrorResponse({
      tag: 'api/health',
      message: '数据库不可用',
      error: new Error('boom'),
      status: 503,
      extra: { ok: false, error: '被覆盖？', requestId: '注入值' },
      env: { NODE_ENV: 'production' },
    });
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.error).toBe('数据库不可用');
    expect(body.requestId).not.toBe('注入值');
  });

  it('运行环境缺少 randomUUID 或 randomUUID 抛错时回退为 req- 前缀的 requestId', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const base = {
      tag: 'api/test',
      message: '失败',
      error: new Error('x'),
      env: { NODE_ENV: 'production' },
    };

    vi.stubGlobal('crypto', {});
    const missing = (await createInternalErrorResponse(base).json()) as { requestId: string };
    expect(missing.requestId).toMatch(/^req-[a-z0-9]+-[a-z0-9]+$/);

    vi.stubGlobal('crypto', {
      randomUUID: () => {
        throw new Error('randomUUID unavailable');
      },
    });
    const throwing = (await createInternalErrorResponse(base).json()) as { requestId: string };
    expect(throwing.requestId).toMatch(/^req-[a-z0-9]+-[a-z0-9]+$/);
  });

  it('每次响应生成不同的 requestId，便于区分并发故障', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const base = {
      tag: 'api/test',
      message: '失败',
      error: new Error('x'),
      env: { NODE_ENV: 'production' },
    };

    const a = (await createInternalErrorResponse(base).json()) as { requestId: string };
    const b = (await createInternalErrorResponse(base).json()) as { requestId: string };

    expect(a.requestId).not.toBe(b.requestId);
  });
});
