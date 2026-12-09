'use client';

import { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { AlertIcon, CheckIcon } from '@/components/ui/icons';

/** Toast 消息结构 */
export interface ToastMessage {
  id: number;
  /** info 用于「参数被你选的组合自动纠正了」这类非错误提示 */
  tone: 'success' | 'error' | 'info';
  text: string;
}

/** Toast 容器 props */
export interface ToastStackProps {
  toasts: ToastMessage[];
  onDismiss: (id: number) => void;
}

/**
 * 轻量 Toast 容器，用于手动快照等操作的结果反馈。
 *
 * 每条消息 3.2 秒后自动消失（可点击立即关闭）；
 * 用 useEffect 注册单条定时器而不是在父组件统一调度，
 * 是因为消息会动态增删，集中调度需要额外的依赖追踪，容易遗漏清理。
 */
export function ToastStack({ toasts, onDismiss }: ToastStackProps) {
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-72 flex-col gap-2">
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} onDismiss={onDismiss} />
      ))}
    </div>
  );
}

function ToastItem({
  toast,
  onDismiss,
}: {
  toast: ToastMessage;
  onDismiss: (id: number) => void;
}) {
  const [visible, setVisible] = useState(true);

  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(false), 3200);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (visible) return;
    const timer = window.setTimeout(() => onDismiss(toast.id), 200);
    return () => window.clearTimeout(timer);
  }, [visible, toast.id, onDismiss]);

  return (
    <div
      role="status"
      onClick={() => setVisible(false)}
      className={cn(
        'glass-card pointer-events-auto flex cursor-pointer items-start gap-2.5 rounded-xl px-4 py-3 text-[13px] leading-relaxed transition-all duration-200',
        visible ? 'animate-fade-in opacity-100' : 'translate-x-2 opacity-0',
      )}
    >
      {toast.tone === 'success' ? (
        <CheckIcon className="mt-0.5 size-4 shrink-0 text-success" />
      ) : (
        <AlertIcon
          className={cn(
            'mt-0.5 size-4 shrink-0',
            toast.tone === 'info' ? 'text-accent-2' : 'text-danger',
          )}
        />
      )}
      <span className="text-ink">{toast.text}</span>
    </div>
  );
}
