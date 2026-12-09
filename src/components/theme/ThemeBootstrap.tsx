import type { ReactElement } from 'react';

/** 与 ThemeProvider 的 storageKey / defaultTheme 保持一致，改一处必须同步另一处 */
const THEME_STORAGE_KEY = 'theme';
const DEFAULT_THEME = 'dark';

/**
 * 主题引导脚本：在页面绘制前把 light/dark class 写到 <html> 上，避免闪白。
 *
 * 为什么不直接用 next-themes 自带的引导脚本：它是把内部函数 `toString()` 后内联进 HTML 的，
 * 而 Worker 产物经过 esbuild 处理（保留函数名的 keepNames 变换）会给这些函数插入
 * `__name(fn, "fn")` 调用，浏览器里没有 `__name`，于是一进页面就抛
 * `ReferenceError: __name is not defined`。本地 dev（Turbopack/Node）不复现，只在线上出现。
 * 所以这里改成一份手写的纯 JS 字符串——字符串字面量不会被任何打包器改写；
 * layout 里同时给 ThemeProvider 传 inert 的 scriptProps，让它的那段坏脚本不再执行。
 */
const THEME_BOOTSTRAP_SCRIPT = `(function(){try{var d=document.documentElement;var t=null;try{t=localStorage.getItem(${JSON.stringify(
  THEME_STORAGE_KEY,
)})}catch(e){}var sys=window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";var theme=t==="light"||t==="dark"||t==="system"?(t==="system"?sys:t):${JSON.stringify(
  DEFAULT_THEME,
)};var list=["light","dark"];d.classList.remove.apply(d.classList,list);d.classList.add(theme);if(theme==="light"||theme==="dark"){d.style.colorScheme=theme}}catch(e){}})();`;

/**
 * 渲染主题引导内联脚本。
 *
 * 必须是同步脚本（非 module、非 defer），并且放在 <body> 最前面：
 * 它在 HTML 解析到该位置时立即执行，先于任何内容绘制，因此不会出现深色页面闪白。
 */
export function ThemeBootstrap(): ReactElement {
  return (
    <script
      // 内联脚本没有 src，加 suppressHydrationWarning 避免与客户端渲染的内容做比对
      suppressHydrationWarning
      dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP_SCRIPT }}
    />
  );
}
