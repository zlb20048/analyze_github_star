import { describe, expect, it, vi } from 'vitest';
import {
  CRON_WINDOWS,
  INTERNAL_ORIGIN,
  runScheduledSnapshots,
  type ScheduledWorkerEnv,
} from './scheduled';

/**
 * Cron 编排纯函数单测（P2-14）。
 *
 * 用注入的 fetchSnapshot 验证按 daily → weekly → monthly 串行、请求参数
 * （daily 带 universe=1、最后窗口带 prune=1）、Bearer 头附加与单窗口失败不中断。
 */

const SCHEDULED_TIME = Date.UTC(2026, 11, 18, 2, 17, 0);
const EXPECTED_AT = new Date(SCHEDULED_TIME).toISOString();

function okResponse(): Response {
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('runScheduledSnapshots', () => {
  it('按 daily → weekly → monthly 串行请求，daily 带 universe=1、最后窗口带 prune=1', async () => {
    const seen: Array<{ url: string; method: string; headers: Headers }> = [];
    const fetchSnapshot = vi.fn(async (request: Request) => {
      seen.push({ url: request.url, method: request.method, headers: request.headers });
      return okResponse();
    });
    const log = vi.fn();
    const error = vi.fn();

    await runScheduledSnapshots({
      fetchSnapshot,
      env: {},
      ctx: { waitUntil: () => {} },
      scheduledTime: SCHEDULED_TIME,
      log,
      error,
    });

    expect(fetchSnapshot).toHaveBeenCalledTimes(3);
    expect(seen.map((item) => item.url)).toEqual([
      `${INTERNAL_ORIGIN}/api/snapshot?window=daily&universe=1`,
      `${INTERNAL_ORIGIN}/api/snapshot?window=weekly`,
      `${INTERNAL_ORIGIN}/api/snapshot?window=monthly&prune=1`,
    ]);
    for (const item of seen) {
      expect(item.method).toBe('POST');
      expect(item.headers.get('x-scheduled-at')).toBe(EXPECTED_AT);
      expect(item.headers.get('authorization')).toBeNull();
    }
    expect(log).toHaveBeenCalledTimes(3);
    expect(log.mock.calls.map(([message]) => String(message))).toEqual(
      CRON_WINDOWS.map((window) => expect.stringContaining(window)),
    );
    expect(error).not.toHaveBeenCalled();
  });

  it('配置 SNAPSHOT_TOKEN 时为所有窗口请求附加 Bearer 令牌', async () => {
    const authHeaders: Array<string | null> = [];
    const env: ScheduledWorkerEnv = { SNAPSHOT_TOKEN: 'cron-secret' };
    const fetchSnapshot = vi.fn(async (request: Request) => {
      authHeaders.push(request.headers.get('authorization'));
      return okResponse();
    });

    await runScheduledSnapshots({
      fetchSnapshot,
      env,
      ctx: {},
      scheduledTime: SCHEDULED_TIME,
      log: () => {},
      error: () => {},
    });

    expect(authHeaders).toEqual([
      'Bearer cron-secret',
      'Bearer cron-secret',
      'Bearer cron-secret',
    ]);
  });

  it('SNAPSHOT_TOKEN 为空串时不附加 Authorization 头', async () => {
    const authHeaders: Array<string | null> = [];
    const fetchSnapshot = vi.fn(async (request: Request) => {
      authHeaders.push(request.headers.get('authorization'));
      return okResponse();
    });

    await runScheduledSnapshots({
      fetchSnapshot,
      env: { SNAPSHOT_TOKEN: '' },
      ctx: {},
      scheduledTime: SCHEDULED_TIME,
      log: () => {},
      error: () => {},
    });

    expect(authHeaders).toEqual([null, null, null]);
  });

  it('每次窗口调用都原样透传 env 与执行上下文 ctx', async () => {
    const env: ScheduledWorkerEnv = { SNAPSHOT_TOKEN: 'cron-secret', EXTRA: 'binding' };
    const ctx = { waitUntil: vi.fn() };
    const seenArgs: Array<[ScheduledWorkerEnv, unknown]> = [];
    const fetchSnapshot = vi.fn(async (_request: Request, workerEnv: ScheduledWorkerEnv, workerCtx: unknown) => {
      seenArgs.push([workerEnv, workerCtx]);
      return okResponse();
    });

    await runScheduledSnapshots({
      fetchSnapshot,
      env,
      ctx,
      scheduledTime: SCHEDULED_TIME,
      log: () => {},
      error: () => {},
    });

    expect(seenArgs).toHaveLength(3);
    for (const [workerEnv, workerCtx] of seenArgs) {
      expect(workerEnv).toBe(env);
      expect(workerCtx).toBe(ctx);
    }
  });

  it('单窗口非 2xx 只记录带状态码与响应体片段的错误，并继续后续窗口', async () => {
    const fetchSnapshot = vi.fn(async (request: Request) => {
      const url = new URL(request.url);
      if (url.searchParams.get('window') === 'weekly') {
        return new Response('upstream exploded', { status: 503 });
      }
      return okResponse();
    });
    const log = vi.fn();
    const error = vi.fn();

    await runScheduledSnapshots({
      fetchSnapshot,
      env: {},
      ctx: {},
      scheduledTime: SCHEDULED_TIME,
      log,
      error,
    });

    expect(fetchSnapshot).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
    const message = String(error.mock.calls[0][0]);
    expect(message).toContain('weekly');
    expect(message).toContain('HTTP 503');
    expect(message).toContain('upstream exploded');
  });

  it('单窗口抛出异常时记录错误并继续其余窗口', async () => {
    let calls = 0;
    const fetchSnapshot = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('fetch boom');
      return okResponse();
    });
    const error = vi.fn();

    await runScheduledSnapshots({
      fetchSnapshot,
      env: {},
      ctx: {},
      scheduledTime: SCHEDULED_TIME,
      log: () => {},
      error,
    });

    expect(fetchSnapshot).toHaveBeenCalledTimes(3);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toContain('fetch boom');
  });

  it('错误响应体过长时只截取前 300 字符，避免日志被大页面淹没', async () => {
    const fetchSnapshot = vi.fn(async () => new Response('x'.repeat(1000), { status: 500 }));
    const error = vi.fn();

    await runScheduledSnapshots({
      fetchSnapshot,
      env: {},
      ctx: {},
      scheduledTime: SCHEDULED_TIME,
      log: () => {},
      error,
    });

    for (const call of error.mock.calls) {
      const message = String(call[0]);
      expect(message.length).toBeLessThan(400);
    }
  });
});
