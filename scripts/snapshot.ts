/**
 * 快照命令行脚本：`npm run snapshot`。
 * 与 POST /api/snapshot 复用同一套 service 逻辑，保证命令行与接口口径一致。
 *
 * 用法：
 *   npm run snapshot                       # 依次抓取 daily/weekly/monthly
 *   npm run snapshot -- --window=weekly    # 只抓取指定窗口
 *   npm run snapshot -- --window=daily,weekly
 */

import { fetchAndPersistSnapshot } from '../src/lib/rankings/service';
import type { TimeWindow } from '../src/lib/types';
import { isTimeWindow } from '../src/lib/utils';

/** 默认抓取三个带 Trending 榜单的窗口；all 窗口没有 Trending 数据，按需手动指定 */
const DEFAULT_WINDOWS: TimeWindow[] = ['daily', 'weekly', 'monthly'];

/** 解析 `--window=` 参数，非法值直接报错，避免「静默抓了空数据」 */
function parseWindows(argv: string[]): TimeWindow[] {
  const arg = argv.find((item) => item.startsWith('--window='));
  if (!arg) return DEFAULT_WINDOWS;

  const raw = arg
    .slice('--window='.length)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  const invalid = raw.filter((item) => !isTimeWindow(item));
  if (invalid.length > 0) {
    throw new Error(`非法窗口：${invalid.join(', ')}；合法值：daily, weekly, monthly, all`);
  }
  return raw as TimeWindow[];
}

async function main(): Promise<void> {
  const windows = parseWindows(process.argv.slice(2));
  for (const window of windows) {
    try {
      const result = await fetchAndPersistSnapshot(window);
      console.log(
        `[snapshot] window=${result.window} date=${result.date} repos=${result.repos} ` +
          `snapshots=${result.snapshots} trending=${result.sources.trending} search=${result.sources.search}`,
      );
    } catch (error) {
      // 单个 window 两条上游全失败时不中断其余 window（它们相互独立），
      // 但要让整体退出码反映失败，避免 cron 把「全失败却退出码 0」误判为成功（P1-4）。
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[snapshot] window=${window} 快照失败：${reason}`);
      process.exitCode = 1;
    }
  }
}

// 成功与失败都显式设置退出码，便于 cron/CI 判断结果；
// 用 process.exitCode 而不是直接 exit(0)，保留上面 catch 中设置的失败码。
main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((error) => {
    console.error('[snapshot] 执行失败：', error);
    process.exit(1);
  });
