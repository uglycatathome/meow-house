import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ConfigStore } from './config/configStore.js';
import { collectHealth, type RunningAgentsPort } from './health/status.js';
import type { LogStore } from './logs/store.js';
import { resolveHousePaths, type HousePaths } from './paths.js';

const CORE_VERSION = '0.0.1';

export interface BuildAppOptions {
  /** 仓库根；默认按 MEOW_ROOT / cwd 解析 */
  root?: string;
  /** Fastify 日志开关，测试里传 false */
  logger?: boolean;
  /**
   * 下面三项是可选的「现有模块注入」。P1 第 5 段由启动装配统一传入；
   * 不传时 `/api/health` 仍然可用，只是少了配置与日志这两块真实状态。
   */
  config?: ConfigStore;
  logStore?: LogStore;
  runner?: RunningAgentsPort;
  startedAt?: Date;
}

/**
 * 宿主装配。
 *
 * P1 逐段往里加模块：第 2 段接上健康探针（配置 / 日志 / 运行中的猫），
 * 第 5 段再接路由、SSE 与启动装配。**这里不加载配置**——那是 index.ts 的职责，
 * 免得「构建一个 app」这种测试行为顺带读一遍用户的 config/。
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? true });
  const paths: HousePaths = resolveHousePaths(options.root);
  const startedAt = options.startedAt ?? new Date();

  /**
   * 探活兼「现在能不能重启」：`running > 0` 说明有班次在跑，部署会打断它。
   * 返回体里的 config.loaded / logs.days 是为了排障时一眼看出「是不是配置没读到」，
   * 而不是让人去翻进程日志。
   */
  app.get('/api/health', async () =>
    collectHealth({
      version: CORE_VERSION,
      startedAt,
      config: options.config,
      logStore: options.logStore,
      runner: options.runner,
    }),
  );

  /**
   * 名册只读。部署期把已安装插件里的猫导出为 web/roster.json（P5 生成），
   * 3D 首页本身零 /api 请求；这个接口只给控制台与排障用。
   */
  app.get('/api/roster', async (_request, reply) => {
    const file = path.join(paths.web, 'roster.json');
    if (!existsSync(file)) {
      return reply.code(503).send({ error: 'roster.json 尚未生成' });
    }
    const raw = await readFile(file, 'utf8');
    return reply.type('application/json').send(raw);
  });

  if (existsSync(paths.web)) {
    await app.register(fastifyStatic, {
      root: paths.web,
      prefix: '/',
      wildcard: false,
    });
  }

  if (existsSync(paths.admin)) {
    // 第二个 register 必须关掉 decorateReply，否则 Fastify 报重复装饰
    await app.register(fastifyStatic, {
      root: paths.admin,
      prefix: '/admin/',
      decorateReply: false,
    });
    app.get('/admin', async (_request, reply) => reply.redirect('/admin/', 308));
  }

  return app;
}
