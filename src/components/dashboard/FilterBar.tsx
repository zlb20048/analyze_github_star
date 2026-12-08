'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { FilterIcon, SearchIcon } from '@/components/ui/icons';

/** 当前生效的筛选条件（均为可选，来自 URL） */
export interface FilterState {
  language: string;
  topic: string;
  keyword: string;
}

/** 需要防抖的文本筛选项；语言是下拉离散操作，不参与防抖 */
type DraftField = 'topic' | 'keyword';

/** 文本输入防抖时长（毫秒）：太短会让 URL 频繁抖动，太长会让用户觉得筛选没生效 */
const DEBOUNCE_MS = 400;

/** 筛选面板 props */
export interface FilterBarProps {
  value: FilterState;
  /**
   * 语言下拉可选项。
   * 必须来自「不受 language 筛选影响」的候选集合：若直接用当前结果的语言聚合，
   * 选中一种语言后下拉里就只剩这一种，用户无法再切到其他语言（P2-10）。
   */
  languageOptions: string[];
  /**
   * 筛选变化回调。
   * 只携带本次真正变化的字段（部分更新），由上层把它合并到「最新 URL 参数」上。
   * 之所以不再提交完整 FilterState：防抖回调执行时闭包里的 value 可能已经过期，
   * 整体覆盖会把用户刚改过的其他字段回滚掉（P1-7）。
   */
  onChange: (patch: Partial<FilterState>) => void;
  onClear: () => void;
}

/** 判断是否存在任一生效筛选 */
export function hasActiveFilters(value: FilterState): boolean {
  return Boolean(value.language || value.topic || value.keyword);
}

/**
 * 筛选面板：语言下拉 + topic 输入 + 关键词输入。
 *
 * 为什么用本地 draft 状态包一层：关键词是文本输入，若每次按键都立刻写 URL
 * 会导致浏览器地址栏历史被打爆、也会让 useSearchParams 消费方频繁重渲染；
 * 这里对文本输入做防抖，下拉/清除按钮等离散操作则立即生效。
 *
 * 防抖期间的关键约束（P1-7）：
 * 1. topic 与 keyword 各自持有独立计时器，跨字段输入不会互相取消、吞掉对方的提交；
 * 2. 待提交内容以 ref 保存，计时器触发时读取的是最新草稿，而不是 400ms 前的闭包快照；
 * 3. 修改只包含当前字段，交给上层做函数式合并，因此不会覆盖在此期间写进 URL 的语言/窗口。
 */
export function FilterBar({ value, languageOptions, onChange, onClear }: FilterBarProps) {
  const [keywordDraft, setKeywordDraft] = useState(value.keyword);
  const [topicDraft, setTopicDraft] = useState(value.topic);
  const [languageDraft, setLanguageDraft] = useState(value.language);

  /**
   * 最新草稿镜像。
   * 防抖计时器在 400ms 后才执行，若读取 state 闭包会拿到调度那一刻的旧值；
   * 用 ref 同步写入，保证提交的永远是用户最后一次输入的内容。
   */
  const draftsRef = useRef<Record<DraftField, string>>({
    topic: value.topic,
    keyword: value.keyword,
  });
  /**
   * 最近一次已提交的值。
   * 用来区分「URL 变化是自己提交后的回显」还是「外部修改（清除筛选、聚合下钻）」，
   * 前者要保留本地更新的草稿，后者要丢弃草稿，避免把旧输入重新写回 URL。
   */
  const lastCommittedRef = useRef<Record<DraftField, string>>({
    topic: value.topic,
    keyword: value.keyword,
  });
  /** 每个字段独立计时器：跨字段输入互不吞并 */
  const timersRef = useRef<Partial<Record<DraftField, number>>>({});

  /**
   * onChange 的 ref 镜像。
   * 计时器回调可能跨越父组件重渲染，读取 ref 可避免把过期回调（旧闭包）带进提交，
   * 也能让 scheduleCommit 本身保持稳定。
   */
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  /** 取消某字段尚未触发的提交任务 */
  const cancelPending = useCallback((field: DraftField) => {
    const timer = timersRef.current[field];
    if (timer !== undefined) {
      window.clearTimeout(timer);
      delete timersRef.current[field];
    }
  }, []);

  // 记录上一次已同步过的 URL 值，用于识别 URL 的外部变化。
  // 在渲染期调整 state 是 React 推荐的「由 props 派生状态」写法，可少一次闪烁渲染。
  const [synced, setSynced] = useState({
    language: value.language,
    topic: value.topic,
    keyword: value.keyword,
  });
  if (
    synced.language !== value.language ||
    synced.topic !== value.topic ||
    synced.keyword !== value.keyword
  ) {
    const previous = synced;
    setSynced({ language: value.language, topic: value.topic, keyword: value.keyword });

    // 语言下拉没有防抖草稿，URL 变化（含自己提交后的回显）直接同步展示值
    if (previous.language !== value.language) setLanguageDraft(value.language);

    (['topic', 'keyword'] as const).forEach((field) => {
      if (previous[field] === value[field]) return;
      // 情况一：这是自己刚提交的值回显，本地草稿已经一致，无需处理
      if (value[field] === draftsRef.current[field]) return;
      // 情况二：较早一次提交的迟到回显（本地已有更新的草稿），保留草稿继续等待下一次提交
      if (value[field] === lastCommittedRef.current[field]) return;
      // 情况三：外部修改（清除筛选、聚合榜下钻、浏览器前进/后退）——丢弃草稿并取消待提交任务，
      // 否则旧草稿会在 400ms 后把刚被清除的条件重新写回 URL。
      cancelPending(field);
      draftsRef.current[field] = value[field];
      lastCommittedRef.current[field] = value[field];
      if (field === 'topic') setTopicDraft(value[field]);
      else setKeywordDraft(value[field]);
    });
  }

  // 卸载时取消所有未提交的防抖任务：否则用户输入后立刻离开页面，
  // 计时器仍会在 400ms 后调用 onChange 触发一次无意义的 router.replace。
  useEffect(
    () => () => {
      cancelPending('topic');
      cancelPending('keyword');
    },
    [cancelPending],
  );

  /**
   * 调度某字段的防抖提交。
   * 每次输入都重置该字段自己的计时器（而不是全局唯一计时器），
   * 这样 topic 与 keyword 在同一时间段的输入不会互相取消。
   */
  const scheduleCommit = useCallback(
    (field: DraftField, nextValue: string) => {
      draftsRef.current[field] = nextValue;
      cancelPending(field);
      timersRef.current[field] = window.setTimeout(() => {
        delete timersRef.current[field];
        // 以触发时刻的最新草稿为准，覆盖用户在 400ms 边界继续输入的情况
        const latest = draftsRef.current[field];
        lastCommittedRef.current[field] = latest;
        onChangeRef.current(field === 'topic' ? { topic: latest } : { keyword: latest });
      }, DEBOUNCE_MS);
    },
    [cancelPending],
  );

  // 用草稿判断是否展示「清除筛选」：用户刚输入、尚未提交时也应能立即清空，而不是等 400ms
  const active = hasActiveFilters({
    language: languageDraft,
    topic: topicDraft,
    keyword: keywordDraft,
  });

  return (
    <div className="glass-card flex flex-wrap items-center gap-2.5 rounded-xl px-4 py-3 sm:px-5">
      <span className="hidden items-center gap-1.5 text-[13px] font-medium text-muted sm:flex">
        <FilterIcon className="size-4" />
        筛选
      </span>

      <select
        aria-label="按语言筛选"
        value={languageDraft}
        onChange={(e) => {
          // 下拉是离散操作，立即提交；只携带 language 字段，不会误伤待提交的文本草稿
          const next = e.target.value;
          setLanguageDraft(next);
          onChange({ language: next });
        }}
        className="focus-ring h-9 rounded-lg border border-line bg-surface/70 px-2.5 text-sm text-ink outline-none"
      >
        <option value="">全部语言</option>
        {languageOptions.map((lang) => (
          <option key={lang} value={lang}>
            {lang}
          </option>
        ))}
      </select>

      <input
        aria-label="按主题筛选"
        placeholder="主题 topic"
        value={topicDraft}
        onChange={(e) => {
          const next = e.target.value;
          setTopicDraft(next);
          scheduleCommit('topic', next);
        }}
        className="focus-ring h-9 w-32 rounded-lg border border-line bg-surface/70 px-2.5 text-sm text-ink outline-none placeholder:text-faint"
      />

      <div className="relative">
        <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-faint" />
        <input
          aria-label="按关键词搜索仓库名或描述"
          placeholder="搜索仓库 / 描述"
          value={keywordDraft}
          onChange={(e) => {
            const next = e.target.value;
            setKeywordDraft(next);
            scheduleCommit('keyword', next);
          }}
          className="focus-ring h-9 w-44 rounded-lg border border-line bg-surface/70 py-1 pl-9 pr-3 text-sm text-ink outline-none placeholder:text-faint sm:w-60"
        />
      </div>

      {active ? (
        <button
          type="button"
          onClick={() => {
            // 取消所有待提交任务（两个字段各自的计时器都要清），
            // 避免「点了清除、400ms 后旧关键词又被写回 URL」
            cancelPending('topic');
            cancelPending('keyword');
            draftsRef.current = { topic: '', keyword: '' };
            lastCommittedRef.current = { topic: '', keyword: '' };
            setKeywordDraft('');
            setTopicDraft('');
            setLanguageDraft('');
            onClear();
          }}
          className="focus-ring ml-auto h-9 rounded-lg border border-line px-3 text-[13px] font-medium text-muted transition hover:border-danger/40 hover:text-danger"
        >
          清除筛选
        </button>
      ) : null}
    </div>
  );
}
