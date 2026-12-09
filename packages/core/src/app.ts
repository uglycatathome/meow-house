import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { attachUser, requireUser } from './auth/guards.js';
import type { SessionStore } from './auth/sessions.js';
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
   * 下面三项是可选的「现有模块注入」。传了就报真实状态；
   * 不传时 `/api/health` 仍然可用，只是少了配置与日志这两块真实状态。
   */
  config?: ConfigStore;
  logStore?: LogStore;
  runner?: RunningAgentsPort;
  /**
   * 会话仓库。**传了才会装 Cookie / 限流 / 登录闸**：
   * 只做探活的最小 app 不需要这些，也不该因为「构建一个 app」就带上鉴权中间件。
   */
  sessions?: SessionStore;
  startedAt?: Date;
}

/**
 * 宿主外壳：探活、名册、静态站、错误处理，以及在给了会话仓库时装上的鉴权闸。
 *
 * **这里不加载配置、不建模块**——那是 `house.ts` 的职责，
 * 免得「构建一个 app」这种测试行为顺带读一遍用户的 `config/`。
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? true });
  const paths: HousePaths = resolveHousePaths(options.root);
  const startedAt = options.startedAt ?? new Date();

  if (options.sessions) {
    await app.register(cookie);
    // global: false —— 只给显式标了 config.rateLimit 的路由（登录）限流，
    // 其余接口跑的是本机流量，全局限流只会误伤 SSE 与控制台轮询
    await app.register(rateLimit, { global: false });

    app.addHook('preHandler', attachUser(options.sessions));
    app.addHook('preHandler', async (request, reply) => {
      // 白名单：内部接口自带 token 鉴权；非 /api 走静态站；探活与名册公开；
      // 登录/登出/取当前用户必须匿名可达，否则连登录页都打不开。
      if (request.url.startsWith('/api/internal')) return;
      if (!request.url.startsWith('/api/')) return;
      if (request.url.startsWith('/api/health')) return;
      if (request.url.startsWith('/api/roster')) return;
      if (request.url.startsWith('/api/auth/login')) return;
      if (request.url.startsWith('/api/auth/me')) return;
      if (request.url.startsWith('/api/auth/logout')) return;
      await requireUser(request, reply);
    });
  }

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

  /**
   * 前端路由回落到 index.html，但 `/api/*` 的 404 必须还是 JSON 404。
   * 不做这条回落，刷新 `/admin/changes` 这种深链接会直接 404。
   */
  if (existsSync(paths.web) || existsSync(paths.admin)) {
    app.setNotFoundHandler((request, reply) => {
      if (request.url === '/api' || request.url.startsWith('/api/')) {
        return reply.code(404).send({ error: 'not-found' });
      }
      reply.header('Cache-Control', 'no-cache');
      if (existsSync(paths.admin) && (request.url === '/admin' || request.url.startsWith('/admin/'))) {
        return reply.sendFile('index.html', paths.admin);
      }
      if (existsSync(paths.web)) return reply.sendFile('index.html', paths.web);
      if (existsSync(paths.admin)) return reply.sendFile('index.html', paths.admin);
      return reply.code(404).send({ error: 'not-found' });
    });
  }

  /** 统一错误体：`{ error }` 是前端唯一认的字段，别的都别指望它读。 */
  app.setErrorHandler((error: FastifyError, request, reply) => {
    request.log.error({ err: error }, 'request failed');
    const status = error.statusCode ?? 400;
    void reply.code(status).send({ error: error.message });
  });

  return app;
}
