import { Suspense } from 'react';
import { DashboardView } from '@/components/dashboard/DashboardView';
import { SkeletonBoard } from '@/components/dashboard/States';

/**
 * 仪表盘首页（服务端组件外壳）。
 *
 * 为什么要包一层 Suspense：`DashboardView` 内部使用 `useSearchParams` 读取
 * window/dimension/筛选条件，Next.js 要求客户端 hook `useSearchParams` 的
 * 消费者必须位于 Suspense 边界内，否则生产构建的静态预渲染会报错。
 * fallback 使用与真实内容同尺寸的骨架屏，避免首屏出现布局跳动。
 */
export default function HomePage() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto max-w-[1440px] px-3 py-4 sm:px-5 sm:py-5">
          <SkeletonBoard />
        </div>
      }
    >
      <DashboardView />
    </Suspense>
  );
}
