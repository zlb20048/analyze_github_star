/**
 * 运行时环境判定的统一入口（P2-1 / P2-18 收口）。
 *
 * 为什么单独抽成共享模块：`isSnapshotAuthorized` 的生产 fail-closed 判定与
 * `api-errors` 的 `detail` 回显开关必须使用同一套「是否生产运行时」口径，
 * 否则会出现「鉴权按生产拒绝、错误响应却按开发回显内部异常」的不一致。
 *
 * 判定规则：
 * - `NEXTJS_ENV === 'production'` 或 `NODE_ENV === 'production'` 任一成立即生产；
 * - 两个变量都未设置（或为空串）时无法确认是开发环境，按生产 fail-closed；
 * - 仅当所有已设置的非空值都是显式 `development` / `test` 时才视为非生产；
 * - 未知值（例如 `staging`）保守按生产处理。
 */
export function isProductionRuntime(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.NEXTJS_ENV === 'production' || env.NODE_ENV === 'production') return true;
  // 空串视为未设置：wrangler 或容器环境可能注入空值，不能据此放行开发路径
  const values = [env.NEXTJS_ENV, env.NODE_ENV].filter(
    (value): value is string => typeof value === 'string' && value.trim() !== '',
  );
  if (values.length === 0) return true;
  // 任一非空值不是显式的 development/test（未知值）都按生产 fail-closed
  return values.some((value) => value !== 'development' && value !== 'test');
}
