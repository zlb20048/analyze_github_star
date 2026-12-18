import {
  computeUniverseDeltas,
  getUniverseRefreshRecord,
  markUniverseRefreshed,
  pruneDeltaRanks,
  pruneUniverseSnapshots,
  recordUniverseMembers,
  recordUniverseSnapshots,
  replaceDeltaRanks,
  upsertRepos,
  type UniverseRefreshRecord,
} from '../db';
import { fetchTopStarsRepos } from '../github/search';
import type { RepoRecord, TimeWindow } from '../types';
import { WINDOWS, todayUtc } from '../utils';

/**
 * 每日「追踪池」刷新。
 *
 * 背景：Trending 只覆盖当天最热的少数仓库，很多长期热门仓库一旦掉出 Trending，
 * 就会从候选池消失，快照历史随之中断。这里每天额外抓取 star 数最高的 1000 个仓库
 * 作为稳定池，只做 upsert + 快照，不写榜单名次；它们的增量由 SQL 预计算到
 * delta_ranks，供榜单在「快照覆盖不足」时补充候选。
 *
 * 设计约束：
 * - 一整天只刷新一次（同一 UTC 日重复触发直接跳过），避免 Cron 重试放大 Search 配额；
 * - 任何失败都只降级为 `ok=false`，绝不向 `/api/snapshot` 抛出异常；
 * - 快照写入与增量预计算相互独立，预计算失败只影响候选补充，不影响已写入的历史。
 */

/** 有 GITHUB_TOKEN 时抓取的页数：10 页 × 100 条 = Search API 允许的最大结果数 */
export const UNIVERSE_PAGES = 10;

/**
 * 无 GITHUB_TOKEN 时抓取的页数。
 * 匿名 Search 限流为 10 次/分钟，抓满 10 页会挤占其他查询；3 页足够覆盖头部热门仓库。
 */
export const UNIVERSE_PAGES_NO_TOKEN = 3;

/** 每个窗口预计算并保留的增量榜条数（与榜单上限同量级，避免无谓存储） */
export const UNIVERSE_TOP_N = 200;

/** 预计算增量榜的保留天数；超过后由每日刷新顺带清理 */
export const DELTA_RANKS_RETENTION_DAYS = 14;

/**
 * 追踪池快照的保留天数。
 * 比增量榜长得多：120 天足以支撑季度视图，同时避免 snapshots 表无限增长。
 */
export const UNIVERSE_SNAPSHOT_RETENTION_DAYS = 120;

/** 需要预计算增量榜的窗口；all 是累计口径，没有「窗口增量」概念 */
const UNIVERSE_WINDOWS: TimeWindow[] = ['daily', 'weekly', 'monthly'];

/**
 * 一次追踪池刷新的结果摘要。
 *
 * 字段全部是「可观测的计数」而不是内部细节，便于 `/api/snapshot` 原样透出：
 * - ok=false 时调用方仍能拿到 requested/pages，判断失败发生在抓取阶段还是写入阶段；
 * - error 只放可公开的错误描述，不包含令牌或上游响应体。
 */
export interface UniverseResult {
  /** 本次刷新是否成功（部分页失败仍视为成功，覆盖不足由 fetched/pages 体现） */
  ok: boolean;
  /** 计划抓取的页数（受令牌与 Search 上限约束） */
  requested: number;
  /** 实际写入的仓库数 */
  fetched: number;
  /** 实际成功读取的页数 */
  pages: number;
  /** 本次写入三个窗口的增量榜总行数 */
  deltaRanks: number;
  /** 失败原因；成功时为 undefined */
  error?: string;
  /**
   * 预计算或写入失败的窗口列表（仅部分失败时出现）。
   * 出现该字段表示本次刷新不完整、未写刷新标记，同日后续触发会重试补齐。
   */
  failedWindows?: TimeWindow[];
  /**
   * 是否为同日去重命中（P2-8）：true 时其他计数是上次成功刷新的摘要，
   * 不是本次新抓取的结果，调用方不应把它理解为「今天抓到了 0 个仓库」。
   */
  deduped?: boolean;
}

/** 把未知异常转成可读文案，避免把 Error 对象直接放进 JSON 响应 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 读取上次刷新记录（日期 + 摘要）；读表失败只警告并视为「没有记录」。
 *
 * 标记读不到时宁可多抓一次，也不能因为标记表异常就让当天永久跳过刷新。
 */
async function readLastRefreshRecord(): Promise<UniverseRefreshRecord | null> {
  try {
    return await getUniverseRefreshRecord();
  } catch (error) {
    console.warn('[universe] 读取刷新标记失败，将按未刷新处理：', error);
    return null;
  }
}

/**
 * 刷新每日追踪池并预计算增量榜。
 *
 * 执行顺序（任一步失败都不会中断后续步骤，除非抓取本身完全失败）：
 * 1. 同日去重：非 force 模式下，标记日期等于今天则直接返回成功摘要；
 * 2. 抓取 Search 头部仓库（无令牌时页数自动收敛）；
 * 3. 全量 upsert repos，并写入当天 snapshots（不写 ranks）；
 * 4. 按 daily/weekly/monthly 预计算正增量，覆盖写入 delta_ranks；
 * 5. 清理过期增量榜与追踪池快照；
 * 6. 写入刷新标记与本次摘要（放在最后，失败时下一次还会重试）。
 *
 * 失败语义（P2-8 / P2-5 收口）：
 * - 三窗口全部失败：返回 `ok=false`、不清理也不写刷新标记，允许同日后续触发重试；
 * - 任一窗口失败（预计算抛错或 `replaceDeltaRanks` 中途批次失败留下缺失/残缺榜单）：
 *   仍继续尝试其余窗口并保持 `ok=true`，但同样**不写刷新标记**并附带
 *   `failedWindows`，让同日后续触发重新完整覆盖，避免残缺榜单被标记为「今日已完成」
 *   而直到次日才修复。
 *
 * @param options.force 跳过同日去重，用于人工补跑（仍然幂等覆盖当天数据）
 * @returns 永不抛错；失败时 ok=false 并带 error
 */
export async function refreshUniverse(options: { force?: boolean } = {}): Promise<UniverseResult> {
  const date = todayUtc();
  const requested = process.env.GITHUB_TOKEN ? UNIVERSE_PAGES : UNIVERSE_PAGES_NO_TOKEN;

  if (!options.force) {
    const lastRefresh = await readLastRefreshRecord();
    if (lastRefresh?.date === date) {
      // 同日去重：优先原样返回上次成功摘要，并用 deduped 明确标记「这是跳过」；
      // 旧标记只有日期没有摘要时返回明确的 deduped 零计数，而不是让调用方
      // 误以为今天真的没抓到任何仓库（P2-8）。
      if (lastRefresh.result) {
        return { ...lastRefresh.result, deduped: true };
      }
      return { ok: true, requested, fetched: 0, pages: 0, deltaRanks: 0, deduped: true };
    }
  }

  let fetched: { repos: RepoRecord[]; pages: number };
  try {
    fetched = await fetchTopStarsRepos(requested);
  } catch (error) {
    console.warn('[universe] 追踪池抓取失败：', error);
    return {
      ok: false,
      requested,
      fetched: 0,
      pages: 0,
      deltaRanks: 0,
      error: describeError(error),
    };
  }

  const fullNames = fetched.repos.map((repo) => repo.fullName);

  try {
    // Search 返回的元数据完整，可以走全量 upsert；不能像 Trending 那样用 partial，
    // 否则 createdAt/topics 等字段会长期停留在旧值。
    await upsertRepos(fetched.repos);
    // 只写 snapshots，不写 ranks：追踪池不是任何榜单窗口的名次来源
    await recordUniverseSnapshots(
      date,
      fetched.repos.map((repo) => ({
        fullName: repo.fullName,
        stars: repo.stars,
        forks: repo.forks,
        issues: repo.issues,
      })),
    );
    // 记录历史成员用于后续按保留期清理掉出名单仓库的快照（P2-6）
    await recordUniverseMembers(date, fullNames);
  } catch (error) {
    console.warn('[universe] 追踪池写库失败：', error);
    return {
      ok: false,
      requested,
      fetched: fetched.repos.length,
      pages: fetched.pages,
      deltaRanks: 0,
      error: describeError(error),
    };
  }

  let deltaRanks = 0;
  const failedWindows: TimeWindow[] = [];
  for (const window of UNIVERSE_WINDOWS) {
    try {
      const rows = await computeUniverseDeltas(date, window, WINDOWS[window].days, UNIVERSE_TOP_N);
      await replaceDeltaRanks(date, window, rows);
      deltaRanks += rows.length;
    } catch (error) {
      // 单个窗口失败不影响其他窗口继续写入；但该窗口可能缺失或只含部分新行
      //（replaceDeltaRanks 先删后写、跨 batch 非原子），必须记录以便上层决定不写标记
      failedWindows.push(window);
      console.warn(`[universe] 预计算 ${window} 增量榜失败：`, error);
    }
  }

  // 三窗口全部失败说明增量榜没有可信的新结果（P2-8）：不写刷新标记，
  // 允许同日再次触发重试；已写入的追踪池 repos/snapshots 是幂等的，重跑会覆盖收敛。
  if (failedWindows.length === UNIVERSE_WINDOWS.length) {
    console.error(`[universe] 三个窗口的增量榜全部失败（date=${date}），不写刷新标记以便重试`);
    return {
      ok: false,
      requested,
      fetched: fetched.repos.length,
      pages: fetched.pages,
      deltaRanks: 0,
      error: '所有窗口增量预计算失败',
    };
  }

  // 部分窗口失败（P2-5 / P2-8 收口）：保持 ok=true 让快照主流程不被阻断，
  // 但不写刷新标记——否则同日后续触发会被去重跳过，残缺的 delta_ranks
  // 只能等到次日才被完整覆盖。同日重试会重新抓取并覆盖写入，最终收敛。
  if (failedWindows.length > 0) {
    console.error(
      `[universe] 部分窗口增量榜失败（date=${date}, windows=${failedWindows.join(',')}），不写刷新标记以便同日重试`,
    );
    return {
      ok: true,
      requested,
      fetched: fetched.repos.length,
      pages: fetched.pages,
      deltaRanks,
      failedWindows,
    };
  }

  try {
    await pruneDeltaRanks(DELTA_RANKS_RETENTION_DAYS);
  } catch (error) {
    console.warn('[universe] 清理过期增量榜失败：', error);
  }

  try {
    // 按历史成员清理，覆盖掉出当日名单的仓库；同日 ranked 快照受 SQL 保护（P2-6）
    await pruneUniverseSnapshots(UNIVERSE_SNAPSHOT_RETENTION_DAYS);
  } catch (error) {
    console.warn('[universe] 清理追踪池快照失败：', error);
  }

  const summary = {
    ok: true,
    requested,
    fetched: fetched.repos.length,
    pages: fetched.pages,
    deltaRanks,
  };

  try {
    // 标记与摘要放在所有写入之后：若前面失败，同一天再次触发仍会重试
    await markUniverseRefreshed(date, summary);
  } catch (error) {
    console.warn('[universe] 写入刷新标记失败，下一次触发可能重复抓取：', error);
  }

  return summary;
}
