import { buildApp } from './app.js';

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? '127.0.0.1';

// 本地开发默认绑回环，避免误暴露到局域网（线上由 Caddy 反代）。
const app = await buildApp();
await app.listen({ port: PORT, host: HOST });

const shutdown = async (signal: string): Promise<void> => {
  app.log.info(`收到 ${signal}，开始关闭`);
  await app.close();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
