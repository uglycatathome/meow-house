import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ActionLibrary } from '../agents/actions.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { AgentRunner } from '../agents/runner.js';
import { runsDir } from '../agents/runner.js';
import type { RunContext, RunContextStore } from '../agents/runContext.js';
import type { Scheduler } from '../agents/scheduler.js';
import type { AgentStateStore } from '../agents/state.js';
import type { CatState } from '../agents/types.js';
import type { AiService } from '../ai/aiService.js';
import { ChangeError } from '../changes/guard.js';
import type { ChangeService } from '../changes/service.js';
import type { ConfigStore } from '../config/configStore.js';
import { SecretNotFoundError } from '../config/namedSecrets.js';
import { DataError, type DataService } from '../data/dataService.js';
import type { OutboxService } from '../delivery/outbox.js';
import type { PluginDeliveryRunner } from '../delivery/pluginDeliverer.js';
import { sendWithDeliverer } from '../delivery/senders.js';
import { deliveryTitle } from '../delivery/titles.js';
import { readMd, writeMd } from '../lib/mdFile.js';
import type { EventLog } from '../logs/logger.js';
import { localDate, type LogStore } from '../logs/store.js';
import type { HousePaths } from '../paths.js';
import type { SseHub } from '../sse/hub.js';
import { assertSecret, PermissionError, type Actor } from '../permissions/capabilities.js';

const writeSchema = z.object({
  zone: z.enum(['inbox', 'channels']),
  channel: z.string().min(1),
  body: z.string().min(1),
  title: z.string().optional(),
  tags: z.array(z.string()).optional(),
  dedupe_key: z.string().optional(),
  source_url: z.string().optional(),
  extra: z.record(z.unknown()).optional(),
});

const aiSchema = z.object({
  messages: z.array(
    z.object({
      role: z.enum(['system', 'user', 'assistant']),
      content: z.string(),
    }),
  ),
  temperature: z.number().optional(),
  maxTokens: z.number().optional(),
  model: z.string().optional(),
});

const stateSchema = z.object({
  state: z.enum(['thinking', 'working', 'transferring', 'walking']),
});

const logSchema = z.object({ message: z.string() });

const listSchema = z.object({
  // 不给 channel = 「我能读的都给我」：按权限过滤，而不是要求调用方逐个频道问
  channel: z.string().min(1).optional(),
  zone: z.enum(['inbox', 'channels']).default('inbox'),
  limit: z.coerce.number().int().positive().default(50),
});

const sentHistoryQuerySchema = z.object({
  username: z.string().min(1),
  days: z.coerce.number().int().positive().max(30).default(7),
  limit: z.coerce.number().int().positive().max(30).default(10),
});

const memorySchema = z.object({ content: z.string() });

const sourcesQuerySchema = z.object({
  channel: z.string().optional(),
  ids: z.string().optional(),
});

const logsQuerySchema = z.object({
  since: z.string().optional(),
  until: z.string().optional(),
  type: z.string().optional(),
  agent: z.string().optional(),
  level: z.enum(['info', 'warn', 'error']).optional(),
  limit: z.coerce.number().int().positive().max(1000).optional(),
});

const logsSummarySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

const actionStartSchema = z.object({ index: z.number().int().nonnegative() });

const actionEndSchema = z.object({
  index: z.number().int().nonnegative(),
  status: z.enum(['success', 'failed']),
  inputCount: z.number().int().nullable().optional(),
  outputCount: z.number().int().nullable().optional(),
  error: z.string().optional(),
});

export interface InternalRouteDeps {
  paths: HousePaths;
  /** 某只猫 / 某个动作插件所在的绝对目录（P9 起插件可能在两个扫描根里） */
  agentDir: (id: string) => string | undefined;
  actionDir: (id: string) => string | undefined;
  runCtx: RunContextStore;
  state: AgentStateStore;
  hub: SseHub;
  data: DataService;
  ai: AiService;
  config: ConfigStore;
  outbox: OutboxService;
  registry: AgentRegistry;
  runner: AgentRunner;
  scheduler: Scheduler;
  changes: ChangeService;
  library: ActionLibrary;
  logStore: LogStore;
  logs?: EventLog;
  /**
   * 插件渠道的运行时。`type: 'plugin'` 的渠道要在子进程里发，
   * 这里只注一个「能发」的回调——内部路由不认识插件注册表，也不该认识。
   */
  pluginDeliverer?: { send: PluginDeliveryRunner['send'] };
}

/**
 * 内部接口 = 插件进程的宿主 API。
 *
 * **鉴权靠一次性 run token**，不是会话 Cookie，也不是 `MEOW_SECRET`：
 * token 由运行器每次运行新发、运行结束立即作废，只承载「这次运行、这只猫」的权限。
 * 拿不到 token 就没法调用，拿到旧 token 也立刻失效。
 *
 * 三条不写清楚就会出事的规则：
 * 1. `x-meow-token` 是历史头名（老仓 `x-mimi-token` 仍兼容），新 SDK 用
 *    `authorization: Bearer <token>`；三种都认，免得客户端升级期间互相打脸。
 * 2. 401 分两类：没带票（调用方写错）与票失效（上一轮运行残留）——后者记
 *    `internal.stale-token`（info），别混进「越权」里天天报警。
 * 3. 4xx 里只有 401/403 算越权，409/400 是正常业务回绝（重复写同一条记录就是 409）。
 */
type InternalRequest = FastifyRequest & { runToken?: string };

function tokenOf(req: FastifyRequest): string {
  return (req as InternalRequest).runToken ?? '';
}

function readToken(req: FastifyRequest): string {
  const authorization = req.headers.authorization;
  if (typeof authorization === 'string' && authorization.toLowerCase().startsWith('bearer ')) {
    return authorization.slice(7).trim();
  }
  for (const name of ['x-meow-token', 'x-mimi-token'] as const) {
    const header = req.headers[name];
    if (typeof header === 'string' && header) return header;
  }
  return '';
}

/**
 * 这次调用的 actor（「谁在做事」）。
 *
 * 运行器已经把 token → 权限表备好了；万一是动作之间（currentIndex 为 null）被调用，
 * 回退到猫那一层。**永远回退到受限身份**，绝不因为「拿不到动作」就放行。
 */
function actorOf(req: FastifyRequest, deps: InternalRouteDeps): Actor {
  const ctx = contextOf(req, deps);
  return deps.runCtx.actor(tokenOf(req)) ?? { agentId: ctx.agentId, capabilities: ctx.agentCapabilities };
}

function contextOf(req: FastifyRequest, deps: InternalRouteDeps): RunContext {
  const ctx = deps.runCtx.resolve(tokenOf(req));
  if (!ctx) throw new Error('缺少 run token');
  return ctx;
}

/** 提示词里的 `{{key}}`：先取动作参数，再取内置值（today / now），都没有就留空。 */
function renderPrompt(text: string, params: Record<string, unknown>): string {
  const builtins: Record<string, string> = {
    today: new Date().toISOString().slice(0, 10),
    now: new Date().toISOString(),
  };
  return text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key: string) => {
    const value = params[key] ?? builtins[key];
    return value === undefined ? '' : String(value);
  });
}

/** 能看别人的猫与动作源码的只有这两只：诊疗师看病、管家调度。 */
const COLLAB = new Set(['doctor-cat', 'butler-cat']);
const MAX_SOURCE_BYTES = 64 * 1024;
const MAX_RUN_BYTES = 32 * 1024;
const MAX_RUNS = 5;

function butlerOnly(ctx: RunContext): void {
  if (ctx.agentId !== 'butler-cat') {
    throw new ChangeError('butler-only', '该接口只对管家开放', 403);
  }
}

function collabOnly(ctx: RunContext): void {
  if (!COLLAB.has(ctx.agentId)) {
    throw new ChangeError('forbidden', '该接口只对诊疗师与管家开放', 403);
  }
}

async function readCapped(file: string, limit: number): Promise<string> {
  try {
    const text = await readFile(file, 'utf8');
    return text.length > limit ? text.slice(0, limit) : text;
  } catch {
    return '';
  }
}

function withPurpose(
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  purpose: string,
): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  if (messages[0]?.role === 'system') {
    return [{ ...messages[0], content: `${purpose}\n\n${messages[0].content}` }, ...messages.slice(1)];
  }
  return [{ role: 'system', content: purpose }, ...messages];
}

export function registerInternalRoutes(app: FastifyInstance, deps: InternalRouteDeps): void {
  app.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.url.startsWith('/api/internal')) return;
    const token = readToken(req);
    if (!token) {
      await reply.code(401).send({ error: 'missing run token' });
      return;
    }
    if (!deps.runCtx.resolve(token)) {
      await reply.code(401).send({ error: 'invalid run token' });
      return;
    }
    (req as InternalRequest).runToken = token;
  });

  // 统一记内部接口的 4xx：401/403 才算越权，其余是正常回绝。
  // 以前一律记 denied，健康日报因此误报「越权拒绝 5 次」，实际全是重复写同一条的 409。
  app.addHook('onSend', async (req: FastifyRequest, reply: FastifyReply, payload) => {
    if (!req.url.startsWith('/api/internal')) return payload;
    if (reply.statusCode < 400) return payload;
    let error = '';
    if (typeof payload === 'string') {
      try {
        error = String((JSON.parse(payload) as { error?: unknown }).error ?? '');
      } catch {
        error = '';
      }
    }
    const ctx = deps.runCtx.resolve(tokenOf(req));
    const stale = reply.statusCode === 401 && error === 'invalid run token';
    const denied = !stale && (reply.statusCode === 401 || reply.statusCode === 403);
    deps.logs?.record(
      stale ? 'internal.stale-token' : denied ? 'internal.denied' : 'internal.rejected',
      { method: req.method, url: req.url.split('?')[0], status: reply.statusCode, error },
      { level: denied ? 'warn' : 'info', agent: ctx?.agentId, runId: ctx?.runId },
    );
    return payload;
  });

  app.post('/api/internal/log', async (req: FastifyRequest) => {
    const body = logSchema.parse(req.body);
    const ctx = contextOf(req, deps);
    req.log.info({ agentId: ctx.agentId, runId: ctx.runId }, body.message);
    return { ok: true };
  });

  app.post('/api/internal/state', async (req: FastifyRequest) => {
    const body = stateSchema.parse(req.body);
    const ctx = contextOf(req, deps);
    const next = deps.state.set(ctx.agentId, body.state as CatState);
    deps.hub.publish('agent.state', { agentId: ctx.agentId, ...next });
    return { ok: true };
  });

  app.post('/api/internal/action/start', async (req: FastifyRequest) => {
    const body = actionStartSchema.parse(req.body);
    const ctx = contextOf(req, deps);
    const action = deps.runCtx.startAction(tokenOf(req), body.index);
    if (action) {
      deps.state.set(ctx.agentId, 'working', { room: action.room });
      deps.hub.publish('agent.action', {
        agentId: ctx.agentId,
        runId: ctx.runId,
        actionId: action.id,
        name: action.name,
        index: action.index,
        total: ctx.actions.length,
        status: 'running',
        room: action.room,
      });
      deps.hub.publish('agent.state', { agentId: ctx.agentId, ...deps.state.get(ctx.agentId) });
    }
    return { ok: true };
  });

  app.post('/api/internal/action/end', async (req: FastifyRequest) => {
    const body = actionEndSchema.parse(req.body);
    const ctx = contextOf(req, deps);
    const action = deps.runCtx.endAction(tokenOf(req), body.index, body);
    if (action) {
      deps.hub.publish('agent.action', {
        agentId: ctx.agentId,
        runId: ctx.runId,
        actionId: action.id,
        name: action.name,
        index: action.index,
        total: ctx.actions.length,
        status: body.status,
        room: action.room,
        error: body.error,
      });
    }
    return { ok: true };
  });

  app.post('/api/internal/data', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = writeSchema.parse(req.body);
    const ctx = contextOf(req, deps);
    // 权限只判在 DataService 里（单点）。路由这里不再预判——
    // 同一件事判两次，迟早会出现「路由放行、服务层拒绝」或反过来的分叉。
    const actor = actorOf(req, deps);

    try {
      const record = await deps.data.write(
        actor,
        { ...body, status: body.zone === 'inbox' ? 'raw' : 'ready' },
      );
      deps.hub.publish('data.created', {
        id: record.id,
        zone: record.zone,
        channel: record.channel,
        agent: ctx.agentId,
      });
      deps.logs?.record(
        'data.written',
        { channel: record.channel, zone: record.zone, id: record.id },
        { agent: ctx.agentId, runId: ctx.runId },
      );
      return { record };
    } catch (error) {
      if (error instanceof PermissionError) {
        return reply.code(403).send({ error: 'forbidden', capability: error.capability, message: error.message });
      }
      if (error instanceof DataError) {
        const status = error.code === 'forbidden' ? 403 : error.code === 'duplicate' ? 409 : 400;
        return reply.code(status).send({ error: error.code, message: error.message });
      }
      throw error;
    }
  });

  app.get('/api/internal/data', async (req: FastifyRequest, reply: FastifyReply) => {
    const query = listSchema.parse(req.query);
    try {
      return {
        records: await deps.data.list(
          { zone: query.zone, channel: query.channel, limit: query.limit },
          actorOf(req, deps),
        ),
      };
    } catch (error) {
      if (error instanceof PermissionError) {
        return reply.code(403).send({ error: 'forbidden', capability: error.capability, message: error.message });
      }
      throw error;
    }
  });

  app.post('/api/internal/ai', async (req: FastifyRequest) => {
    const body = aiSchema.parse(req.body);
    const ctx = contextOf(req, deps);
    const action = deps.runCtx.current(tokenOf(req));
    const ai = action?.ai ?? ctx.ai;
    // 配额先判再发请求：超了就不该花出去，而不是先花再报错
    deps.runCtx.quotaOf(tokenOf(req))?.assertTokens(ctx.usage);
    // 猫自己的 prompt.md 作为「身份说明」拼在最前面：它比动作提示词更能定住语气
    // 找不到猫目录时不要退化成「相对 cwd 读 prompt.md」——那会读到另一个文件
    const agentDir = deps.agentDir(ctx.agentId);
    const purpose = agentDir ? await readCapped(path.join(agentDir, 'prompt.md'), 8192) : '';
    const messages = purpose ? withPurpose(body.messages, purpose) : body.messages;
    let result;
    try {
      result = await deps.ai.chat({
        providerId: ai.provider,
        model: body.model ?? ai.model,
        temperature: body.temperature ?? ai.temperature,
        messages,
        maxTokens: body.maxTokens ?? action?.ai.maxTokens,
      }, actorOf(req, deps));
    } catch (error) {
      deps.logs?.record(
        'ai.error',
        {
          provider: ai.provider,
          model: body.model ?? ai.model,
          message: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        },
        { level: 'error', agent: ctx.agentId, runId: ctx.runId },
      );
      throw error;
    }
    deps.runCtx.addUsage(tokenOf(req), result.usage);
    return result;
  });

  app.get('/api/internal/context', async (req: FastifyRequest) => {
    const ctx = contextOf(req, deps);
    return {
      trigger: ctx.trigger,
      chain: ctx.chain,
      depth: ctx.depth,
      parentRunId: ctx.parentRunId,
      input: ctx.input ?? null,
      authorizedTargets: ctx.authorizedTargets,
    };
  });

  app.get('/api/internal/agents', async (req: FastifyRequest, reply: FastifyReply) => {
    const ctx = contextOf(req, deps);
    try {
      collabOnly(ctx);
    } catch (error) {
      return reply.code(403).send({ error: (error as ChangeError).code });
    }
    const agents = [];
    for (const agent of deps.registry.list()) {
      agents.push({
        id: agent.id,
        cat: agent.cat,
        roleName: agent.cat.role,
        runtime: deps.state.get(agent.id),
        lastRun: await deps.runner.lastRun(agent.id),
      });
    }
    return { agents };
  });

  app.get('/api/internal/agents/:id/source', async (req: FastifyRequest, reply: FastifyReply) => {
    const ctx = contextOf(req, deps);
    try {
      collabOnly(ctx);
    } catch (error) {
      return reply.code(403).send({ error: (error as ChangeError).code });
    }
    const { id } = req.params as { id: string };
    const agent = deps.registry.get(id);
    if (!agent) return reply.code(404).send({ error: 'not-found' });
    const resolved = deps.registry.resolved(id);
    const actions = await Promise.all(
      agent.actions.map(async (instance) => {
        const action = resolved.find((item) => item.id === instance.id);
        return {
          id: instance.id,
          name: action?.name ?? instance.id,
          mode: instance.mode,
          prompt: await readCapped(action?.promptPath ?? '', MAX_SOURCE_BYTES),
          code: await readCapped(action?.scriptPath ?? '', MAX_SOURCE_BYTES),
        };
      }),
    );
    const runDir = runsDir(deps.paths, id);
    let files: string[] = [];
    try {
      files = (await readdir(runDir)).filter((name) => name.endsWith('.md')).sort().reverse();
    } catch {
      files = [];
    }
    const recentRuns = [];
    for (const file of files.slice(0, MAX_RUNS)) {
      recentRuns.push(await readCapped(path.join(runDir, file), MAX_RUN_BYTES));
    }
    // capabilities 不外露：它决定这只猫能调哪些内部接口，给它自己看没有意义
    const { capabilities: _capabilities, ...meta } = agent;
    return {
      meta,
      prompt: await readCapped(path.join(deps.agentDir(id) ?? id, 'prompt.md'), MAX_SOURCE_BYTES),
      actions,
      recentRuns,
    };
  });

  app.get('/api/internal/actions', async (req: FastifyRequest, reply: FastifyReply) => {
    const ctx = contextOf(req, deps);
    try {
      butlerOnly(ctx);
    } catch (error) {
      return reply.code(403).send({ error: (error as ChangeError).code });
    }
    const users = new Map<string, Array<{ agentId: string; mode: string }>>();
    for (const agent of deps.registry.list()) {
      for (const instance of agent.actions) {
        const list = users.get(instance.id) ?? [];
        list.push({ agentId: agent.id, mode: instance.mode });
        users.set(instance.id, list);
      }
    }
    return {
      actions: deps.library.list().map((meta) => ({
        id: meta.id,
        name: meta.name,
        room: meta.room,
        hasPrompt: Boolean(meta.prompt),
        hasScript: Boolean(meta.script),
        usedBy: users.get(meta.id) ?? [],
      })),
    };
  });

  app.get('/api/internal/actions/:id/source', async (req: FastifyRequest, reply: FastifyReply) => {
    const ctx = contextOf(req, deps);
    try {
      butlerOnly(ctx);
    } catch (error) {
      return reply.code(403).send({ error: (error as ChangeError).code });
    }
    const { id } = req.params as { id: string };
    const meta = deps.library.get(id);
    if (!meta) return reply.code(404).send({ error: 'action-not-found' });
    const dir = deps.actionDir(id);
    if (!dir) return reply.code(404).send({ error: 'action-not-found' });
    return {
      id,
      prompt: meta.prompt ? await readCapped(path.join(dir, meta.prompt), MAX_SOURCE_BYTES) : '',
      script: meta.script ? await readCapped(path.join(dir, meta.script), MAX_SOURCE_BYTES) : '',
    };
  });

  app.post('/api/internal/agents/:id/fix', async (req: FastifyRequest, reply: FastifyReply) => {
    const ctx = contextOf(req, deps);
    if (ctx.agentId !== 'doctor-cat') {
      return reply.code(403).send({ error: 'doctor-only' });
    }
    const { id } = req.params as { id: string };
    // 四条前置条件都是「防止医生猫乱来」：不能治自己、必须有授权、必须真病了、24h 内最多两次
    if (id === ctx.agentId) return reply.code(403).send({ error: 'self-target' });
    if (!ctx.authorizedTargets.includes(id)) {
      return reply.code(403).send({ error: 'no-authorized-target' });
    }
    if (deps.state.get(id).state !== 'sick') {
      return reply.code(409).send({ error: 'not-sick' });
    }
    const body = z
      .object({
        reason: z.string().min(1).max(2000),
        files: z.array(z.object({ path: z.string().min(1), content: z.string() })).min(1).max(5),
      })
      .parse(req.body);

    const recent = await deps.changes.countAutoFixes(id, 24 * 3600 * 1000);
    if (recent >= 2) {
      return reply.code(429).send({ error: 'doctor-fix-limit', message: '24 小时内已自动修复 2 次' });
    }

    try {
      const record = await deps.changes.propose({
        actor: ctx.agentId,
        target: id,
        source: 'auto',
        reason: body.reason,
        files: body.files,
        runId: ctx.runId,
        basedOnRun:
          ctx.input && typeof ctx.input === 'object'
            ? String((ctx.input as { runId?: string }).runId ?? '') || null
            : null,
      });
      await deps.changes.apply(record.id, ctx.agentId, { auto: true });
      // 修完立刻让那只猫再跑一次验证；结果写回变更记录，不阻塞当前请求
      void deps.scheduler
        .enqueue(id, 'agent', { parentRunId: ctx.runId, chain: ['doctor-cat'], depth: 1, input: { changeId: record.id } })
        .then((result) => (result ? deps.changes.setVerification(record.id, result.runId, result.status) : null))
        .catch(() => undefined);
      return { changeId: record.id, status: 'applied' };
    } catch (error) {
      if (error instanceof ChangeError) {
        return reply.code(error.statusCode).send({ error: error.code, message: error.message });
      }
      throw error;
    }
  });

  app.post('/api/internal/changes', async (req: FastifyRequest, reply: FastifyReply) => {
    const ctx = contextOf(req, deps);
    if (ctx.agentId !== 'butler-cat') {
      return reply.code(403).send({ error: 'butler-only' });
    }
    const body = z
      .object({
        scope: z.enum(['agent', 'shared']).optional(),
        target: z.string().min(1).optional(),
        actionId: z.string().min(1).optional(),
        reason: z.string().min(1).max(2000),
        files: z.array(z.object({ path: z.string().min(1), content: z.string() })).min(1).max(5),
      })
      .parse(req.body);
    const scope = body.scope ?? 'agent';
    try {
      if (scope === 'shared') {
        if (!body.actionId) return reply.code(400).send({ error: 'action-required' });
        const record = await deps.changes.propose({
          actor: ctx.agentId,
          target: body.actionId,
          scope: 'shared',
          source: 'butler',
          reason: body.reason,
          files: body.files,
          runId: ctx.runId,
        });
        return { changeId: record.id, status: 'proposed' };
      }
      const target = body.target ?? '';
      if (!target) return reply.code(400).send({ error: 'target-required' });
      if (target === ctx.agentId) return reply.code(403).send({ error: 'self-target' });
      const record = await deps.changes.propose({
        actor: ctx.agentId,
        target,
        scope: 'agent',
        source: 'butler',
        reason: body.reason,
        files: body.files,
        runId: ctx.runId,
      });
      return { changeId: record.id, status: 'proposed' };
    } catch (error) {
      if (error instanceof ChangeError) {
        return reply.code(error.statusCode).send({ error: error.code, message: error.message });
      }
      throw error;
    }
  });

  app.get('/api/internal/changes', async (req: FastifyRequest, reply: FastifyReply) => {
    const ctx = contextOf(req, deps);
    try {
      collabOnly(ctx);
    } catch (error) {
      return reply.code(403).send({ error: (error as ChangeError).code });
    }
    return { changes: await deps.changes.list({ actor: ctx.agentId }) };
  });

  app.get('/api/internal/logs', async (req: FastifyRequest, reply: FastifyReply) => {
    const ctx = contextOf(req, deps);
    try {
      collabOnly(ctx);
    } catch (error) {
      return reply.code(403).send({ error: (error as ChangeError).code });
    }
    const query = logsQuerySchema.parse(req.query);
    return { logs: await deps.logStore.query(query) };
  });

  app.get('/api/internal/logs/summary', async (req: FastifyRequest, reply: FastifyReply) => {
    const ctx = contextOf(req, deps);
    try {
      collabOnly(ctx);
    } catch (error) {
      return reply.code(403).send({ error: (error as ChangeError).code });
    }
    const { date } = logsSummarySchema.parse(req.query);
    const target = date ?? localDate(new Date(Date.now() - 24 * 3600 * 1000));
    return { date: target, summary: await deps.logStore.summary(target) };
  });

  app.get('/api/internal/memory', async (req: FastifyRequest) => {
    const ctx = contextOf(req, deps);
    const agentDir = deps.agentDir(ctx.agentId);
    if (!agentDir) return { content: '' };
    const file = path.join(agentDir, 'memory', 'memory.md');
    try {
      return { content: (await readMd(file)).body };
    } catch {
      return { content: '' };
    }
  });

  app.put('/api/internal/memory', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = memorySchema.parse(req.body);
    const ctx = contextOf(req, deps);
    const agentDir = deps.agentDir(ctx.agentId);
    // 没有目录就别写：`path.join('', …)` 会落到内核的 cwd 上，写出一份「看起来成功」的野文件
    if (!agentDir) return reply.code(404).send({ error: 'agent-not-found' });
    await writeMd(path.join(agentDir, 'memory', 'memory.md'), { schema: 1, kind: 'memory' }, body.content);
    return { ok: true };
  });

  app.get('/api/internal/sources', async (req: FastifyRequest, reply: FastifyReply) => {
    const query = sourcesQuerySchema.parse(req.query);
    const ctx = contextOf(req, deps);
    void ctx;
    const actor = actorOf(req, deps);
    // 源列表按频道给：能读哪些频道，就能看见哪些频道的源。
    if (query.channel && !actor.capabilities.canReadData(query.channel)) {
      return reply.code(403).send({ error: 'forbidden' });
    }
    const channels = query.channel ? [query.channel] : actor.capabilities.readScope();
    const ids = query.ids ? query.ids.split(',').filter(Boolean) : undefined;
    return {
      sources: deps.config
        .getSources(undefined)
        .filter((source) => (ids ? ids.includes(source.id) : channels.includes(source.channel)))
        .map((source) => ({
          id: source.id,
          type: source.type,
          url: source.url,
          tags: source.tags,
          ...(source.list_url ? { list_url: source.list_url } : {}),
          ...(source.link_pattern ? { link_pattern: source.link_pattern } : {}),
          ...(source.title_include?.length ? { title_include: source.title_include } : {}),
          ...(source.items_path ? { items_path: source.items_path } : {}),
          ...(source.headers ? { headers: source.headers } : {}),
          ...(source.max_age_days ? { max_age_days: source.max_age_days } : {}),
          ...(source.max_items ? { max_items: source.max_items } : {}),
        })),
    };
  });

  app.get('/api/internal/prompt', async (req: FastifyRequest) => {
    const action = deps.runCtx.current(tokenOf(req));
    if (!action?.promptPath) return { content: '' };
    try {
      const raw = await readFile(action.promptPath, 'utf8');
      return { content: renderPrompt(raw, action.params) };
    } catch {
      return { content: '' };
    }
  });

  /**
   * 读一把房主登记的密钥（清单里的 `secret:<名字>`）。
   *
   * 三条规则：
   * 1. **先判权限，再查有没有这把钥匙**。反过来的话，「403 还是 404」就等于
   *    把屋子里登记过哪些名字变成可以逐个试出来的信息；
   * 2. 明文只走这条通道、不落任何日志：审计记名字，不记内容；
   * 3. 同一次运行里重复读同一把钥匙只记一条（见 `RunContextStore.markSecretRead`）。
   */
  app.get('/api/internal/secret/:name', async (req: FastifyRequest, reply: FastifyReply) => {
    const { name } = req.params as { name: string };
    const ctx = contextOf(req, deps);
    try {
      assertSecret(actorOf(req, deps), name);
      const secret = deps.config.resolveNamedSecret(name);
      if (deps.runCtx.markSecretRead(tokenOf(req), name)) {
        deps.logs?.record('secret.read', { name }, { agent: ctx.agentId, runId: ctx.runId });
      }
      return { secret };
    } catch (error) {
      if (error instanceof PermissionError) {
        return reply
          .code(403)
          .send({ error: 'forbidden', capability: error.capability, message: error.message });
      }
      if (error instanceof SecretNotFoundError) {
        return reply.code(404).send({ error: error.code, message: error.message });
      }
      // 剩下的多半是「密文解不开」（主密钥变了）：这是房主的配置问题，按统一错误体回
      throw error;
    }
  });

  app.get('/api/internal/subscriptions', async (req: FastifyRequest) => {
    // 一个频道都读不到 = 没配订阅相关权限，别把订阅者名单泄给它
    if (actorOf(req, deps).capabilities.readScope().length === 0) {
      return { subscriptions: [] };
    }
    return { subscriptions: deps.config.getSubscriptions().filter((sub) => sub.enabled) };
  });

  // 供主编做跨天去重：返回该订阅者近期已成功发送的日报正文（只读 data/sent）
  app.get('/api/internal/sent', async (req: FastifyRequest, reply: FastifyReply) => {
    const ctx = contextOf(req, deps);
    if (ctx.agentId !== 'digest-editor') {
      return reply.code(403).send({ error: 'forbidden' });
    }
    const query = sentHistoryQuerySchema.parse(req.query);
    return { digests: await deps.outbox.recentSent(query.username, query) };
  });

  app.post('/api/internal/outbox', async (req: FastifyRequest) => {
    const { replace, ...input } = z
      .object({
        id: z.string().min(1),
        username: z.string().min(1),
        deliverer: z.string().min(1),
        target: z.string().min(1),
        channels: z.array(z.string()),
        itemCount: z.number().int().nonnegative(),
        markdown: z.string().min(1),
        deliverAt: z.string().min(1).optional(),
        // 同一封还在排队时用新内容覆盖（周报周五更新、周六才发）
        replace: z.boolean().optional(),
      })
      .parse(req.body);
    const actor = actorOf(req, deps);
    if (replace) {
      const outcome = await deps.outbox.replacePending(input, actor);
      return { created: outcome === 'created', replaced: outcome === 'replaced' };
    }
    const created = await deps.outbox.enqueue(input, actor);
    return { created };
  });

  app.get('/api/internal/outbox', async (req: FastifyRequest) => {
    // due=0 时连「还没到计划时间」的一起返回，供手动/调试补发
    const dueOnly = (req.query as { due?: string }).due !== '0';
    return { batches: await deps.outbox.pending({ dueOnly }, actorOf(req, deps)) };
  });

  /** 日报送达时刻：subs-enqueue 取它算 deliverAt，与调度器读的是同一份配置。 */
  app.get('/api/internal/delivery/daily', async () => deps.config.getDailyDelivery());

  /** 周报送达时刻：weekly-enqueue 取它算 deliverAt，与调度器读的是同一份配置。 */
  app.get('/api/internal/delivery/weekly', async () => deps.config.getWeeklyDelivery());

  // 按 id 读一封（排队中或已发出都算）：主编猫靠它判断「今天这封是不是空的」
  app.get('/api/internal/outbox/:id', async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const batch = await deps.outbox.get(id, actorOf(req, deps));
    if (!batch) return reply.code(404).send({ error: 'not-found' });
    return { batch };
  });

  app.post('/api/internal/outbox/:id/deliver', async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const actor = actorOf(req, deps);
    // 指定 id 投递时不看计划时间：运维要能强制补发一封
    const batch = (await deps.outbox.pending({ dueOnly: false }, actor)).find((item) => item.id === id);
    if (!batch) return reply.code(404).send({ error: 'not-found' });
    try {
      await deps.outbox.deliver(id, {
        deliverer: batch.deliverer,
        send: async (target) => {
          await sendWithDeliverer(
            deps.config.resolveDeliverer(target.deliverer),
            target.target,
            {
              // 标题日期跟着正文走，周报的送达日与周线锚点不会再打成两个日期
              title: deliveryTitle(target),
              markdown: target.markdown,
            },
            {
              plugin: async (deliverer, pluginTarget, message) => {
                if (!deps.pluginDeliverer) throw new Error('投递器插件运行时没有接上（装配漏了）');
                await deps.pluginDeliverer.send(deliverer, pluginTarget, message);
              },
            },
          );
        },
      }, actor);
      return { ok: true };
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}
