import { defineCloudflareConfig } from '@opennextjs/cloudflare';

/**
 * OpenNext（Cloudflare Workers）构建配置。
 *
 * 这里刻意保持最简：应用是全动态渲染的（每次请求都读 D1 拉实时榜单），
 * 没有启用 ISR / 增量缓存，因此不需要配置 R2/KV/DO 缓存后端。
 * 如果以后要加增量缓存（例如把榜单响应缓存 60 秒），再按官方文档
 * 补 incrementalCache / tagCache 即可。
 */
export default defineCloudflareConfig({});
