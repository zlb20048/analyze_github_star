import type { TimeWindow } from './types';

/** 各时间窗口的天数与展示文案 */
export const WINDOWS: Record<TimeWindow, { days: number; label: string; short: string; since: string | null }> = {
  daily: { days: 1, label: '今日新增', short: '今日', since: 'daily' },
  weekly: { days: 7, label: '本周新增', short: '本周', since: 'weekly' },
  monthly: { days: 30, label: '本月新增', short: '本月', since: 'monthly' },
  all: { days: 0, label: '累计 Star', short: '全部', since: null },
};

/** 合法窗口列表，供 API 校验与 UI 渲染复用 */
export const TIME_WINDOWS: TimeWindow[] = ['daily', 'weekly', 'monthly', 'all'];

/**
 * 历史快照实际落库的窗口。
 * Cron 与手动快照脚本只采集 daily/weekly/monthly，`ranks` 表不存在 all 记录，
 * 因此历史视图仅支持这三个窗口；单独导出供服务层、API 错误响应与前端禁用逻辑复用。
 */
export const HISTORICAL_WINDOWS: TimeWindow[] = ['daily', 'weekly', 'monthly'];

/** 合法维度列表 */
export const DIMENSIONS = ['star-delta', 'new-repos', 'language', 'topic', 'owner'] as const;

/** 维度展示文案 */
export const DIMENSION_LABELS: Record<string, string> = {
  'star-delta': 'Star 增量',
  'new-repos': '新星仓库',
  language: '语言',
  topic: '主题',
  owner: '组织 / 作者',
};

/**
 * 返回 N 天前的 UTC 日期（YYYY-MM-DD）。
 * 使用 UTC 是为了让快照主键与 GitHub 的日期字段保持同一时区口径。
 */
export function daysAgo(days: number, from = new Date()): string {
  const d = new Date(from);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/** 今天的 UTC 日期（YYYY-MM-DD），用作快照主键 */
export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * 把 `YYYY-MM-DD` 日期沿 UTC 平移指定天数（正数向后、负数向前）。
 *
 * 独立于 `daysAgo` 的意义：历史榜单需要以「快照日期」而不是「今天」为锚点
 * 计算窗口起点，因此统一用「日期字符串 + 偏移」表达，避免调用方各自 new Date。
 * 非法日期原样返回，保证脏数据不会产生 Invalid Date 字符串。
 */
export function shiftDate(date: string, days: number): string {
  const parsed = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return date;
  return new Date(parsed + days * 86_400_000).toISOString().slice(0, 10);
}

/** 判断字符串是否为合法时间窗口 */
export function isTimeWindow(value: string | undefined | null): value is TimeWindow {
  return !!value && (TIME_WINDOWS as string[]).includes(value);
}

/** 数字格式化：1234 -> 1.2k，1234567 -> 1.2m */
export function formatCount(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}m`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

/** 带千分位的整数格式化 */
export function formatInt(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return new Intl.NumberFormat('en-US').format(Math.round(value));
}

/** 相对时间文案（中文，仅用于展示） */
export function formatRelativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '未知';
  const diff = Date.now() - then;
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

/** 合并 className，过滤假值 */
export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ');
}
