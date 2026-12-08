import type { NextConfig } from 'next';
import { initOpenNextCloudflareForDev } from '@opennextjs/cloudflare';

/**
 * 让 `next dev` 也能拿到 Cloudflare 绑定（本地 D1 模拟库）。
 *
 * 数据层已经改为 D1：src/lib/db/d1.ts 通过 `getCloudflareContext()` 取 env.DB。
 * 这个调用会在开发时用 wrangler 的 getPlatformProxy 起一个本地 miniflare，
 * 从而在 `npm run dev` 下也能读写本地 D1（数据文件在 .wrangler/ 下）。
 * 必须在 next.config 顶层调用一次，重复调用只会打警告。
 */
initOpenNextCloudflareForDev();

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [{ protocol: 'https', hostname: 'avatars.githubusercontent.com' }],
  },
  /**
   * 允许在开发时通过非 localhost 的主机名访问 dev server。
   *
   * 为什么必须显式配置：Next 16 的 dev server 默认只放行 `Origin` 为
   * `localhost` / `*.localhost` 的请求，其余来源（127.0.0.1、局域网 IP、
   * 远程 IDE 端口转发域名等）访问 `/_next/*` 下的开发资源时会被直接
   * 打断（源码见 next/dist/server/lib/router-utils/block-cross-site-dev.js）。
   * 其中 HMR 的 WebSocket 通道一旦被拒，Turbopack 的客户端就永远不会完成
   * 引导，React 也就不会水合：页面只显示服务端渲染出来的那层骨架屏，
   * 既不发起任何 /api 请求，控制台里也没有 HMR 连接日志——表现就是
   * 「一直加载、始终没有数据」，极易被误判成接口慢或后端卡死。
   *
   * 这里显式列出的都是本机开发常用入口，不涉及生产构建（该配置仅 dev 生效）。
   */
  allowedDevOrigins: ['127.0.0.1', '0.0.0.0', 'nj-zixiangliu', '10.10.101.28'],
};

export default nextConfig;
