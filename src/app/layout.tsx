import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { Geist, Geist_Mono } from 'next/font/google';
import { ThemeProvider } from 'next-themes';
import './globals.css';

/**
 * 拉丁字符使用 Geist；中文由 globals.css 中的系统字体栈兜底。
 * display=swap 让首屏先在系统字体下渲染，避免字体下载阻塞页面。
 */
const geistSans = Geist({
  variable: '--font-geist-sans',
  subsets: ['latin'],
  display: 'swap',
});

/** 等宽字体用于数字与代码式标识（仓库全名、增量数值） */
const geistMono = Geist_Mono({
  variable: '--font-geist-mono',
  subsets: ['latin'],
  display: 'swap',
});

export const metadata: Metadata = {
  title: {
    default: 'GitHub Pulse · GitHub 热度仪表盘',
    template: '%s · GitHub Pulse',
  },
  description:
    '聚合 GitHub Trending 与 Search API 的仓库热度仪表盘：按日/周/月查看 star 增量、语言分布、仓库年龄与历史趋势。',
  applicationName: 'GitHub Pulse',
  keywords: ['GitHub', 'Trending', '仪表盘', 'star 增量', '开源'],
};

/**
 * 根布局。
 * suppressHydrationWarning 是 next-themes 的要求：主题 class 在客户端脚本执行后
 * 才写到 <html> 上，服务端与客户端首帧的 class 必然不同，压制这一层的警告
 * 不会影响子节点的 hydration 校验。
 */
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="zh-CN"
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable}`}
    >
      <body className="min-h-screen antialiased">
        <ThemeProvider
          attribute="class"
          defaultTheme="dark"
          enableSystem
          disableTransitionOnChange
        >
          {children}
        </ThemeProvider>
      </body>
    </html>
  );
}
