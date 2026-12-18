/**
 * 增量数值的正/负/零配色（P2-13）。
 *
 * 与 `RankDeltaBadge` 的语义保持一致：正数成功色、负数危险色、零中性色。
 * 抽成纯函数便于聚合表桌面/移动两种布局共用，也能单独单测避免样式漂移。
 */
export function deltaToneClass(delta: number): string {
  if (delta > 0) return 'text-success';
  if (delta < 0) return 'text-danger';
  return 'text-faint';
}
