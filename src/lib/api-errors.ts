import { NextResponse } from 'next/server';
import { isProductionRuntime } from './runtime-env';

/**
 * API 内部错误响应工具（P2-1）。
 *
 * 为什么统一收口：此前六个 API route 在 500/503 分支各自拼接
 * `detail: error.message`，生产环境会把 D1 报错、上游地址、内部堆栈片段
 * 直接回显给调用方。这里统一改成「通用错误 + 请求 ID」，原始异常只写服务端日志，
 * 既能避免信息泄漏，又能靠 `requestId` 把客户端反馈与服务端日志对上。
 *
 * 开发环境如需在响应里看到原始异常，必须显式设置 `EXPOSE_ERROR_DETAIL=1`
 * 且运行时不是生产（与鉴权共用 `isProductionRuntime`：`NEXTJS_ENV`/`NODE_ENV`
 * 任一为 production、两者均未设置或未知值都按生产处理）；生产即使误设该开关也不回显。
 */

/** 开发环境回显 detail 的显式开关环境变量名 */
export const EXPOSE_ERROR_DETAIL_ENV = 'EXPOSE_ERROR_DETAIL';

/**
 * 是否允许在错误响应中回显原始异常 `detail`。
 *
 * 双重条件缺一不可：生产环境禁止回显（即使误配了环境变量），
 * 非生产环境也需显式开启，避免本地默认多出一个调用方容易依赖的非契约字段。
 * 生产判定复用 `isProductionRuntime`，覆盖只配置 `NEXTJS_ENV=production` 的
 * Worker 运行时（此时 `NODE_ENV` 可能未注入，不能只看 `NODE_ENV`）。
 */
export function shouldExposeErrorDetail(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return !isProductionRuntime(env) && env[EXPOSE_ERROR_DETAIL_ENV] === '1';
}

/**
 * 生成用于日志关联的请求 ID。
 *
 * 优先使用 Web Crypto 的 `randomUUID()`（Node 与 Workers 均可用）；
 * 极端环境缺失时退回时间戳 + 随机串，保证日志里总有一个可搜索的标识。
 */
function createRequestId(): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObj?.randomUUID) {
    try {
      return cryptoObj.randomUUID();
    } catch {
      // 极少数受限运行时的 randomUUID 可能抛错，继续走兜底实现
    }
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 内部错误响应参数 */
export interface InternalErrorResponseOptions {
  /** 日志标签，例如 `api/rankings`，便于过滤服务端日志 */
  tag: string;
  /** 返回给调用方的通用错误文案（中文可读，不包含内部异常细节） */
  message: string;
  /** 原始异常，仅写入服务端日志与显式开发开关下的 `detail` */
  error: unknown;
  /** HTTP 状态码：只能用于 500 或 503 内部错误 */
  status?: 500 | 503;
  /**
   * 需要合并进响应体的公开字段（例如 health 的 `{ ok: false }`）。
   * 合并顺序保证 `error` / `requestId` 不会被 extra 覆盖。
   */
  extra?: Record<string, unknown>;
  /** 可注入环境变量，供单测确定性验证生产/开发分支 */
  env?: Record<string, string | undefined>;
}

/**
 * 构造内部错误响应：记录服务端日志并返回脱敏后的 JSON。
 *
 * @returns `{ error, requestId, ...extra }`；仅当显式开发开关开启时额外带 `detail`
 */
export function createInternalErrorResponse({
  tag,
  message,
  error,
  status = 500,
  extra,
  env = process.env,
}: InternalErrorResponseOptions): NextResponse {
  const requestId = createRequestId();
  // 服务端日志保留完整异常与请求 ID；这是排查唯一可信来源
  console.error(`[${tag}] requestId=${requestId} ${message}：`, error);

  const body: Record<string, unknown> = {
    ...extra,
    error: message,
    requestId,
  };
  if (shouldExposeErrorDetail(env)) {
    body.detail = error instanceof Error ? error.message : String(error);
  }
  return NextResponse.json(body, { status });
}
