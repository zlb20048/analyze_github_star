import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // better-sqlite3 是原生模块，必须交给 Node 运行时直接加载，避免被打包器处理
  serverExternalPackages: ['better-sqlite3'],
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
