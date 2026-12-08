import type { SVGProps } from 'react';

/**
 * 内联 SVG 图标集。
 * 项目约束禁止引入图标依赖，因此统一用 24×24 stroke 图标；
 * 所有图标继承 currentColor，尺寸通过 className（如 size-4）控制。
 */
export type IconProps = SVGProps<SVGSVGElement>;

/** 图标通用属性：线性描边、圆角端点，与整站的细边框视觉一致 */
const baseProps: IconProps = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
  focusable: false,
};

/** 品牌脉冲图标（GitHub Pulse） */
export function PulseIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <path d="M3 12h4l2.5-7 4 14L16 12h5" />
    </svg>
  );
}

/** 太阳图标：表示当前为暗色，点击切到亮色 */
export function SunIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </svg>
  );
}

/** 月亮图标：表示当前为亮色，点击切到暗色 */
export function MoonIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a6.6 6.6 0 0 0 9.8 9.8Z" />
    </svg>
  );
}

/** 刷新图标 */
export function RefreshIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <path d="M21 12a9 9 0 1 1-2.6-6.4" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}

/** 相机/快照图标 */
export function CameraIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <path d="M4 7h3l1.5-2h7L17 7h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1Z" />
      <circle cx="12" cy="13" r="3.2" />
    </svg>
  );
}

/** 搜索图标 */
export function SearchIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

/** 关闭图标 */
export function CloseIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

/** 上升箭头 */
export function ArrowUpIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <path d="M12 19V5M6 11l6-6 6 6" />
    </svg>
  );
}

/** 下降箭头 */
export function ArrowDownIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <path d="M12 5v14M6 13l6 6 6-6" />
    </svg>
  );
}

/** 外链图标 */
export function ExternalLinkIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <path d="M14 4h6v6M20 4l-9 9" />
      <path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5" />
    </svg>
  );
}

/** Star 图标 */
export function StarIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9Z" />
    </svg>
  );
}

/** Fork 图标 */
export function ForkIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <circle cx="6" cy="5" r="2.2" />
      <circle cx="18" cy="5" r="2.2" />
      <circle cx="12" cy="19" r="2.2" />
      <path d="M6 7.2v3.3a2.5 2.5 0 0 0 2.5 2.5h7A2.5 2.5 0 0 0 18 10.5V7.2M12 13v3.8" />
    </svg>
  );
}

/** Issue 图标 */
export function IssueIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 8v4.5M12 16h.01" />
    </svg>
  );
}

/** 勾选/成功图标 */
export function CheckIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <path d="m5 12.5 4.5 4.5L19 7" />
    </svg>
  );
}

/** 警告图标：用于 stale 与数据不足提示 */
export function AlertIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <path d="M12 4 2.8 20h18.4L12 4Z" />
      <path d="M12 9v5M12 17.5h.01" />
    </svg>
  );
}

/** 筛选图标 */
export function FilterIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <path d="M4 5h16l-6 7v6l-4 2v-8L4 5Z" />
    </svg>
  );
}

/** 对比/图层图标：用于把仓库加入雷达对比 */
export function CompareIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <path d="M12 3v18" />
      <path d="M5 7a5 5 0 0 0 0 10M19 7a5 5 0 0 1 0 10" />
    </svg>
  );
}

/** 右箭头：用于「打开详情」提示 */
export function ChevronRightIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <path d="m9 5 7 7-7 7" />
    </svg>
  );
}

/** 数据库/历史图标：用于覆盖天数提示 */
export function HistoryIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <path d="M3 12a9 9 0 1 0 2.7-6.4" />
      <path d="M3 4v5h5" />
      <path d="M12 8v4.2l2.8 1.6" />
    </svg>
  );
}

/** 链接复制图标 */
export function LinkIcon(props: IconProps) {
  return (
    <svg {...baseProps} {...props}>
      <path d="M10 13.5a4 4 0 0 0 5.7 0l2.6-2.6a4 4 0 0 0-5.7-5.7L11.4 6.4" />
      <path d="M14 10.5a4 4 0 0 0-5.7 0l-2.6 2.6a4 4 0 0 0 5.7 5.7l1.2-1.2" />
    </svg>
  );
}
