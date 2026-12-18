import { beforeEach, describe, expect, it } from 'vitest';
import {
  RATE_LIMIT_MAX_CLIENTS,
  RATE_LIMIT_MAX_REQUESTS,
  RATE_LIMIT_WINDOW_MS,
  checkRateLimit,
  enforceRateLimit,
  getClientIp,
  getRateLimitTrackedClients,
  resetRateLimitState,
} from './rate-limit';

/**
 * 公开接口限流单测（P1-6a）。
 * 不依赖 Next 路由文件：直接验证计数窗口、429 响应形状与 IP 提取规则。
 */

beforeEach(() => {
  resetRateLimitState();
});

describe('getClientIp 客户端 IP 提取', () => {
  it('优先取 cf-connecting-ip', () => {
    const headers = new Headers({
      'cf-connecting-ip': '203.0.113.7',
      'x-forwarded-for': '198.51.100.1, 198.51.100.2',
    });
    expect(getClientIp(headers)).toBe('203.0.113.7');
  });

  it('没有 cf-connecting-ip 时取 x-forwarded-for 第一段', () => {
    const headers = new Headers({ 'x-forwarded-for': ' 198.51.100.1 , 10.0.0.1' });
    expect(getClientIp(headers)).toBe('198.51.100.1');
  });

  it('两种头都缺失时归并为 unknown，避免无头请求绕过限流', () => {
    expect(getClientIp(new Headers())).toBe('unknown');
  });
});

describe('checkRateLimit / enforceRateLimit', () => {
  it('窗口内未超限时放行，第 121 次触发 429 且带 Retry-After', async () => {
    const now = 1_800_000_000_000;
    const headers = new Headers({ 'cf-connecting-ip': '203.0.113.9' });

    for (let i = 0; i < RATE_LIMIT_MAX_REQUESTS; i += 1) {
      expect(enforceRateLimit(headers, 'rankings', now)).toBeNull();
    }

    const blocked = enforceRateLimit(headers, 'rankings', now);
    expect(blocked).not.toBeNull();
    expect(blocked!.status).toBe(429);
    const retryAfter = Number(blocked!.headers.get('retry-after'));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThan(0);
    const body = (await blocked!.json()) as { error?: string };
    expect(body.error).toContain('请求过于频繁');
  });

  it('不同路由 scope 使用独立计数桶，互不挤占额度（P2 评审观察）', () => {
    const now = 1_800_000_000_000;
    const headers = new Headers({ 'cf-connecting-ip': '203.0.113.10' });

    for (let i = 0; i < RATE_LIMIT_MAX_REQUESTS; i += 1) {
      expect(enforceRateLimit(headers, 'rankings', now)).toBeNull();
    }
    expect(enforceRateLimit(headers, 'rankings', now)?.status).toBe(429);

    // rankings 额度耗尽后，同一 IP 访问 repos 仍应放行
    expect(enforceRateLimit(headers, 'repos', now)).toBeNull();
    expect(enforceRateLimit(headers, 'repos', now)).toBeNull();
  });

  it('scope 归一化：缺省、空串与纯空白共享 default 桶，前后空白与显式名称同桶', () => {
    const now = 1_800_000_000_000;
    const headers = new Headers({ 'cf-connecting-ip': '203.0.113.11' });

    for (let i = 0; i < RATE_LIMIT_MAX_REQUESTS; i += 1) {
      expect(enforceRateLimit(headers, undefined, now)).toBeNull();
    }
    expect(enforceRateLimit(headers, undefined, now)?.status).toBe(429);
    expect(enforceRateLimit(headers, '   ', now)?.status).toBe(429);
    expect(enforceRateLimit(headers, 'default', now)?.status).toBe(429);

    const other = new Headers({ 'cf-connecting-ip': '203.0.113.12' });
    for (let i = 0; i < RATE_LIMIT_MAX_REQUESTS; i += 1) {
      expect(enforceRateLimit(other, ' rankings ', now)).toBeNull();
    }
    expect(enforceRateLimit(other, 'rankings', now)?.status).toBe(429);
    expect(enforceRateLimit(other, 'repos', now)).toBeNull();
  });

  it('计数窗口结束后重置计数', () => {
    const identifier = '198.51.100.20';
    const start = 1_800_000_000_000;
    for (let i = 0; i < RATE_LIMIT_MAX_REQUESTS; i += 1) {
      expect(checkRateLimit(identifier, start).allowed).toBe(true);
    }
    expect(checkRateLimit(identifier, start).allowed).toBe(false);

    const afterWindow = start + RATE_LIMIT_WINDOW_MS + 1;
    const reset = checkRateLimit(identifier, afterWindow);
    expect(reset.allowed).toBe(true);
    expect(reset.remaining).toBe(RATE_LIMIT_MAX_REQUESTS - 1);
  });

  it('不同 IP 的计数互不影响', () => {
    const start = 1_800_000_000_000;
    for (let i = 0; i < RATE_LIMIT_MAX_REQUESTS; i += 1) {
      checkRateLimit('203.0.113.1', start);
    }
    expect(checkRateLimit('203.0.113.1', start).allowed).toBe(false);
    expect(checkRateLimit('203.0.113.2', start).allowed).toBe(true);
  });

  it('跟踪的客户端数量有上限，超出时淘汰最旧条目', () => {
    const start = 1_800_000_000_000;
    for (let i = 0; i < RATE_LIMIT_MAX_CLIENTS + 5; i += 1) {
      checkRateLimit(`ip-${i}`, start);
    }
    expect(getRateLimitTrackedClients()).toBeLessThanOrEqual(RATE_LIMIT_MAX_CLIENTS);
    // 最旧的 ip-0 已被淘汰，再次访问会得到全新窗口（remaining 从上限减 1 开始）
    const fresh = checkRateLimit('ip-0', start);
    expect(fresh.allowed).toBe(true);
    expect(fresh.remaining).toBe(RATE_LIMIT_MAX_REQUESTS - 1);
  });

  it('达到容量上限时先清理过期窗口，避免过期条目挤掉有效客户端', () => {
    const start = 1_800_000_000_000;
    for (let i = 0; i < RATE_LIMIT_MAX_CLIENTS; i += 1) {
      checkRateLimit(`old-${i}`, start);
    }
    // 窗口已全部过期：新客户端到来时应先清空过期项，而不是淘汰仍有效的条目
    const afterWindow = start + RATE_LIMIT_WINDOW_MS;
    const fresh = checkRateLimit('new-client', afterWindow);
    expect(fresh.allowed).toBe(true);
    expect(getRateLimitTrackedClients()).toBe(1);
  });

  it('Retry-After 按剩余窗口向上取整，窗口边界恰好重置', () => {
    const start = 1_800_000_000_000;
    for (let i = 0; i < RATE_LIMIT_MAX_REQUESTS; i += 1) {
      checkRateLimit('retry-ip', start);
    }
    const blocked = checkRateLimit('retry-ip', start);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSeconds).toBe(60);

    // 窗口过去 1.5 秒：剩余 58.5 秒应向上取整为 59 秒
    const later = checkRateLimit('retry-ip', start + 1_500);
    expect(later.allowed).toBe(false);
    expect(later.retryAfterSeconds).toBe(59);

    // resetAt <= now 时立即重置为新窗口
    const boundary = checkRateLimit('retry-ip', start + RATE_LIMIT_WINDOW_MS);
    expect(boundary.allowed).toBe(true);
    expect(boundary.remaining).toBe(RATE_LIMIT_MAX_REQUESTS - 1);
  });
});
