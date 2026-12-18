import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasFlag, parseBaseUrl, parseWindows, shootSnapshot } from './snapshot';

/**
 * 快照脚本纯逻辑单测（P2-14）。
 *
 * 脚本仅在作为主模块直接运行时才执行 main；这里只 import 导出的参数解析与
 * shootSnapshot，注入假 fetch 验证请求构造、错误透传与超时文案，不发真实网络请求。
 */

const originalPulseUrl = process.env.PULSE_URL;

beforeEach(() => {
  delete process.env.PULSE_URL;
});

afterEach(() => {
  if (originalPulseUrl === undefined) delete process.env.PULSE_URL;
  else process.env.PULSE_URL = originalPulseUrl;
  vi.restoreAllMocks();
});

describe('参数解析', () => {
  it('hasFlag 支持 --flag 与 --flag=value 两种写法', () => {
    expect(hasFlag(['--universe'], '--universe')).toBe(true);
    expect(hasFlag(['--universe=1'], '--universe')).toBe(true);
    expect(hasFlag(['--universex'], '--universe')).toBe(false);
    expect(hasFlag([], '--universe')).toBe(false);
  });

  it('parseWindows 默认三个窗口，逗号分隔会裁剪空白', () => {
    expect(parseWindows([])).toEqual(['daily', 'weekly', 'monthly']);
    expect(parseWindows(['--window=daily, weekly'])).toEqual(['daily', 'weekly']);
    expect(parseWindows(['--window=all'])).toEqual(['all']);
  });

  it('parseWindows 忽略空片段，--window= 空值回落到默认窗口', () => {
    expect(parseWindows(['--window=daily,, weekly,'])).toEqual(['daily', 'weekly']);
    expect(parseWindows(['--window='])).toEqual(['daily', 'weekly', 'monthly']);
  });

  it('parseWindows 遇到非法窗口直接抛错并列出合法值', () => {
    expect(() => parseWindows(['--window=daily,bogus'])).toThrow(/非法窗口：bogus/);
    expect(() => parseWindows(['--window=daily,bogus'])).toThrow(/daily, weekly, monthly, all/);
  });

  it('parseBaseUrl 优先 --url，其次 PULSE_URL，并去掉尾部斜杠', () => {
    expect(parseBaseUrl([])).toBe('http://localhost:3000');
    process.env.PULSE_URL = 'https://env.example.com///';
    expect(parseBaseUrl([])).toBe('https://env.example.com');
    expect(parseBaseUrl(['--url=https://flag.example.com/'])).toBe('https://flag.example.com');
  });
});

describe('shootSnapshot', () => {
  it('构造带 window/universe 的 POST 请求，配置令牌时附加 Bearer 头', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          ok: true,
          window: 'daily',
          date: '2026-12-18',
          repos: 10,
          snapshots: 10,
          sources: { trending: true, search: true },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const result = await shootSnapshot('https://pulse.example.com', 'daily', true, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: { SNAPSHOT_TOKEN: 'script-secret' },
    });

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('https://pulse.example.com/api/snapshot?window=daily&universe=1');
    expect(requests[0].init?.method).toBe('POST');
    const headers = requests[0].init?.headers as Record<string, string>;
    expect(headers['content-type']).toBe('application/json');
    expect(headers.authorization).toBe('Bearer script-secret');
    expect(requests[0].init?.signal).toBeInstanceOf(AbortSignal);
    expect(result.window).toBe('daily');
    expect(result.repos).toBe(10);
  });

  it('未配置令牌时不附加 Authorization 头', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers.authorization).toBeUndefined();
      return new Response(JSON.stringify({ ok: true, window: 'weekly' }), { status: 200 });
    });

    const result = await shootSnapshot('http://localhost:3000', 'weekly', false, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: {},
    });

    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('非 2xx 或 ok=false 时抛出含状态码、错误、sources 的消息', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: '上游全部失败',
            detail: 'debug detail',
            sources: { trending: false, search: false },
          }),
          { status: 503, headers: { 'content-type': 'application/json' } },
        ),
    );

    await expect(
      shootSnapshot('http://localhost:3000', 'daily', false, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        env: {},
      }),
    ).rejects.toThrow(
      /HTTP 503 上游全部失败：debug detail（trending=false, search=false）/,
    );
  });

  it('响应不是 JSON 时抛出含状态码与原文片段的错误', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('<html>bad gateway</html>', { status: 502 }),
    );

    await expect(
      shootSnapshot('http://localhost:3000', 'daily', false, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        env: {},
      }),
    ).rejects.toThrow(/窗口 daily 返回非 JSON 响应（HTTP 502）：<html>bad gateway<\/html>/);
  });

  it('请求超时被转换为带窗口与超时值的可读错误', async () => {
    const fetchImpl = vi.fn(async () => {
      const timeout = new Error('timed out');
      timeout.name = 'TimeoutError';
      throw timeout;
    });

    await expect(
      shootSnapshot('http://localhost:3000', 'monthly', false, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        env: {},
        timeoutMs: 1234,
      }),
    ).rejects.toThrow('窗口 monthly 请求超时（超过 1234ms）');
  });

  it('AbortError 同样被转换为带窗口与超时值的可读错误', async () => {
    const fetchImpl = vi.fn(async () => {
      const aborted = new Error('The operation was aborted');
      aborted.name = 'AbortError';
      throw aborted;
    });

    await expect(
      shootSnapshot('http://localhost:3000', 'weekly', false, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        env: {},
        timeoutMs: 4321,
      }),
    ).rejects.toThrow('窗口 weekly 请求超时（超过 4321ms）');
  });

  it('上游挂起且不响应 AbortSignal 时，独立计时仍会按时报超时（fake timers）', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(() => new Promise<Response>(() => {}));
      const pending = shootSnapshot('http://localhost:3000', 'daily', false, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        env: {},
        timeoutMs: 50,
      });
      const assertion = expect(pending).rejects.toThrow('窗口 daily 请求超时（超过 50ms）');
      await vi.advanceTimersByTimeAsync(50);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('普通网络错误原样抛出，不被误标为超时', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });

    await expect(
      shootSnapshot('http://localhost:3000', 'daily', false, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        env: {},
      }),
    ).rejects.toThrow('ECONNREFUSED');
  });
});
