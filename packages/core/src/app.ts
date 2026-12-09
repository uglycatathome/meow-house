import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveHousePaths, type HousePaths } from './paths.js';

const CORE_VERSION = '0.0.1';

export interface BuildAppOptions {
  /** 仓库根；默认按 MEOW_ROOT / cwd 解析 */
  root?: string;
  /** Fastify 日志开关，测试里传 false */
  logger?: boolean;
}

/**
 * P0 的最小宿主：只提供只读接口 + 两个静态目录。
 *
 * 刻意不引入调度、数据、投递 —— 那是 P1 的事。P0 的目标是让「3D 小屋 + 控制台
 * 能被同一个进程提供」，并把路径与端口约定钉死，后续每期只往里加模块。
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? true });
  const paths: HousePaths = resolveHousePaths(options.root);

  app.get('/api/health', async () => ({
    ok: true,
    core: '@meow-house/core',
    version: CORE_VERSION,
  }));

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
