'use client';

import { useEffect, useState } from 'react';
import { useTheme } from 'next-themes';
import { cn } from '@/lib/utils';
import { MoonIcon, SunIcon } from './icons';

/** 主题切换按钮 props */
export interface ThemeToggleProps {
  className?: string;
}

/**
 * 明暗主题切换按钮。
 *
 * 为什么需要 mounted 守卫：服务端不知道用户系统偏好与 localStorage 中的选择，
 * 直接按 resolvedTheme 渲染图标会造成 hydration 不一致并让图标闪一下。
 * 首帧渲染一个同尺寸占位，挂载后再显示真实图标。
 */
export function ThemeToggle({ className }: ThemeToggleProps) {
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);

  useEffect(() => setMounted(true), []);

  const isDark = resolvedTheme !== 'light';

  return (
    <button
      type="button"
      aria-label={isDark ? '切换到亮色主题' : '切换到暗色主题'}
      title={isDark ? '切换到亮色主题' : '切换到暗色主题'}
      onClick={() => setTheme(isDark ? 'light' : 'dark')}
      className={cn(
        'focus-ring inline-flex size-10 items-center justify-center rounded-lg border border-line bg-surface/60 text-muted transition hover:border-line-strong hover:text-ink',
        className,
      )}
    >
      {mounted ? (
        isDark ? (
          <SunIcon className="size-[18px]" />
        ) : (
          <MoonIcon className="size-[18px]" />
        )
      ) : (
        // 占位保持按钮尺寸稳定，避免挂载后工具栏跳动
        <span className="size-[18px]" aria-hidden />
      )}
    </button>
  );
}
