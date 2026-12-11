import { access, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ActionLibrary } from '../agents/actions.js';
import type { CopyService } from '../agents/copy.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { AgentRunner } from '../agents/runner.js';
import { runsDir } from '../agents/runner.js';
import type { Scheduler } from '../agents/scheduler.js';
import type { AgentStateStore } from '../agents/state.js';
import { requireAdmin } from '../auth/guards.js';
import { writeMd } from '../lib/mdFile.js';
import type { HousePaths } from '../paths.js';
import type { ReloadCoordinator } from '../runtime/reload.js';

/**
 * 猫的读取与编辑。
 *
 * 权限边界只有一条：**会员看到的是「猫现在在干嘛」，管理员看到的是「这只猫怎么写的」**。
 * prompt、脚本、内存、参数一律只对 admin 返回——那里面可能有运维细节与个人偏好。
 */
export function registerAgentRoutes(
  app: FastifyInstance,
  deps: {
    paths: HousePaths;
    /** 某只猫所在的绝对目录（P9 起由扫描结果回答，不靠「根 + id」拼） */
    agentDir: (id: string) => string | undefined;
    /** 新建猫写进哪个根（有外挂就写外挂，否则内置） */
    writableDir: string;
    library: ActionLibrary;
    copy: CopyService;
    reload: ReloadCoordinator;
    registry: AgentRegistry;
    runner: AgentRunner;
    scheduler: Scheduler;
    state: AgentStateStore;
  },
): void {
  /** 已存在的猫按它自己的目录读写；找不到就是装配问题，别兜底猜路径。 */
  const dirOf = (id: string): string => {
    const dir = deps.agentDir(id);
    if (!dir) throw new Error(`找不到猫 ${id} 的插件目录`);
    return dir;
  };
  app.get('/api/agents', async (req) => {
    const admin = req.user?.role === 'admin';
    const agents: Array<Record<string, unknown>> = [];
    for (const agent of deps.registry.list()) {
      agents.push({
        id: agent.id,
        cat: agent.cat,
        roleName: agent.cat.role,
        runtime: deps.state.get(agent.id),
        lastRun: await deps.runner.lastRun(agent.id),
        ...(admin ? { triggers: agent.triggers, limits: agent.limits } : {}),
      });
    }
    return { agents };
  });

  app.get('/api/agents/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const agent = deps.registry.get(id);
    if (!agent) return reply.code(404).send({ error: 'not-found' });

    const base = {
      id: agent.id,
      cat: agent.cat,
      roleName: agent.cat.role,
      runtime: deps.state.get(id),
      lastRun: await deps.runner.lastRun(id),
    };
    const resolved = deps.registry.resolved(id);
    if (req.user?.role !== 'admin') {
      return {
        ...base,
        actions: agent.actions.map((instance) => ({
          id: instance.id,
          name: resolved.find((action) => action.id === instance.id)?.name ?? instance.id,
          mode: instance.mode,
        })),
      };
    }

    return {
      ...base,
      meta: agent,
      actions: await Promise.all(
        agent.actions.map(async (instance) => {
          const action = resolved.find((item) => item.id === instance.id);
          return {
            id: instance.id,
            name: action?.name ?? instance.id,
            mode: instance.mode,
            room: action?.room ?? null,
            params: action?.params ?? {},
            hasPrompt: action?.promptPath != null,
            hasScript: action?.scriptPath != null,
            prompt: await readText(action?.promptPath ?? ''),
            ...(instance.mode === 'copy' ? { copyHasUpdate: await deps.copy.hasUpdate(id, instance.id) } : {}),
          };
        }),
      ),
      resolved: resolved.map((action) => ({
        id: action.id,
        name: action.name,
        room: action.room,
        io: action.io,
        params: action.params,
      })),
      copyState: await Promise.all(
        agent.actions
          .filter((action) => action.mode === 'copy')
          .map(async (action) => ({ id: action.id, hasUpdate: await deps.copy.hasUpdate(id, action.id) })),
      ),
      prompt: await readText(path.join(dirOf(id), 'prompt.md')),
      code: await readText(path.join(dirOf(id), 'main.ts')),
      memory: await readText(path.join(dirOf(id), 'memory', 'memory.md')),
    };
  });

  /** 手动叫一班：只入队，不等它跑完——跑一次可能好几分钟，HTTP 不该挂着。 */
  app.post('/api/agents/:id/run', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!deps.registry.get(id)) return reply.code(404).send({ error: 'not-found' });
    void deps.scheduler.enqueue(id, 'manual');
    return reply.code(202).send({ queued: true, agentId: id });
  });

  app.post('/api/agents', { preHandler: requireAdmin }, async (req, reply) => {
    const body = z
      .object({
        id: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/),
        cat: z.object({
          name: z.string().min(1),
          role: z.string().min(1),
          breed: z.string().min(1),
          palette: z.object({ coat: z.string(), accent: z.string() }),
        }),
        triggers: z
          .array(z.object({ cron: z.string().optional(), event: z.string().optional(), manual: z.boolean().optional() }))
          .min(1),
        limits: z.object({
          timeoutSec: z.number().int().positive().default(300),
          retries: z.number().int().min(0).default(1),
          maxConcurrent: z.number().int().positive().default(1),
          misfire: z.enum(['skip', 'run_once']).default('skip'),
        }),
        ai: z.object({
          provider: z.string().min(1),
          model: z.string().min(1),
          temperature: z.number().min(0).max(2).default(0.3),
        }),
        actions: z
          .array(
            z.object({
              id: z.string().min(1),
              mode: z.enum(['reference', 'copy']).default('reference'),
              params: z.record(z.unknown()).default({}),
              ai: z
                .object({
                  provider: z.string().optional(),
                  model: z.string().optional(),
                  temperature: z.number().min(0).max(2).optional(),
                  maxTokens: z.number().int().positive().optional(),
                })
                .optional(),
            }),
          )
          .min(1),
      })
      .parse(req.body);

    // 新建写「可写的那个根」（内置在镜像里通常只读）
    const dir = path.join(deps.writableDir, body.id);
    try {
      await access(dir);
      return reply.code(409).send({ error: 'agent-exists' });
    } catch {
      // 继续
    }

    const ids = body.actions.map((action) => action.id);
    if (new Set(ids).size !== ids.length) return reply.code(400).send({ error: 'duplicate-action' });

    const draft = { ...body, schema: 3 as const, io: { read: [], write: [] } };
    let resolved;
    try {
      // 校验「这些动作引用得对不对」：猫还没落盘，目录就是将要写入的那个
      resolved = deps.library.resolveAgent(draft, dir);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : 'invalid-actions' });
    }
    // io 由动作的声明反推：让用户手填权限等于让他给自己开洞
    const io = {
      read: [...new Set(resolved.flatMap((action) => action.io.read))],
      write: [...new Set(resolved.flatMap((action) => action.io.write))],
    };

    await mkdir(path.join(dir, 'memory'), { recursive: true });
    await mkdir(runsDir(deps.paths, body.id), { recursive: true });
    try {
      for (const instance of body.actions) {
        if (instance.mode === 'copy') await deps.copy.createCopy(body.id, instance.id);
      }
      await writeMd(path.join(dir, 'agent.md'), { ...body, schema: 3, io });
      await deps.reload.reloadAgents();
    } catch (error) {
      // 建到一半失败就整只撤掉：留下半个目录，下次 POST 会报 agent-exists 而且删不掉
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    return reply.code(201).send({ id: body.id, io });
  });

  app.put('/api/agents/:id/actions/:actionId/mode', { preHandler: requireAdmin }, async (req, reply) => {
    const { id, actionId } = req.params as { id: string; actionId: string };
    const body = z.object({ mode: z.enum(['reference', 'copy']) }).parse(req.body);
    const agent = deps.registry.get(id);
    if (!agent) return reply.code(404).send({ error: 'not-found' });
    const instance = agent.actions.find((action) => action.id === actionId);
    if (!instance) return reply.code(404).send({ error: 'action-not-in-agent' });

    if (body.mode === 'copy' && instance.mode !== 'copy') {
      await deps.copy.createCopy(id, actionId);
    }
    if (body.mode === 'reference' && instance.mode === 'copy') {
      await deps.copy.removeCopy(id, actionId);
    }
    const actions = agent.actions.map((action) => (action.id === actionId ? { ...action, mode: body.mode } : action));
    await writeMd(path.join(dirOf(id), 'agent.md'), { ...agent, actions });
    await deps.reload.reloadAgents();
    return { ok: true, mode: body.mode };
  });

  app.post('/api/agents/:id/actions/:actionId/sync', { preHandler: requireAdmin }, async (req, reply) => {
    const { id, actionId } = req.params as { id: string; actionId: string };
    const body = z.object({ mode: z.enum(['reference', 'copy']) }).parse(req.body);
    const agent = deps.registry.get(id);
    if (!agent) return reply.code(404).send({ error: 'not-found' });
    const instance = agent.actions.find((action) => action.id === actionId);
    if (!instance || instance.mode !== 'copy') return reply.code(409).send({ error: 'not-copy' });

    if (body.mode === 'reference') {
      await deps.copy.removeCopy(id, actionId);
    } else {
      await deps.copy.syncFromLibrary(id, actionId);
    }
    const actions = agent.actions.map((action) => (action.id === actionId ? { ...action, mode: body.mode } : action));
    await writeMd(path.join(dirOf(id), 'agent.md'), { ...agent, actions });
    await deps.reload.reloadAgents();
    return { ok: true, mode: body.mode };
  });

  app.put('/api/agents/:id/actions/:actionId/prompt', { preHandler: requireAdmin }, async (req, reply) => {
    const { id, actionId } = req.params as { id: string; actionId: string };
    const body = z.object({ content: z.string() }).parse(req.body);
    const agent = deps.registry.get(id);
    if (!agent) return reply.code(404).send({ error: 'not-found' });
    const instance = agent.actions.find((action) => action.id === actionId);
    // 只允许改副本：直接改共享库的 prompt 会波及所有引用的猫，那条路走「变更提案」
    if (!instance || instance.mode !== 'copy') {
      return reply.code(409).send({ error: 'prompt-only-in-copy-mode' });
    }
    const localDir = path.join(dirOf(id), 'actions', actionId);
    const meta = deps.library.get(actionId);
    if (!meta?.prompt) return reply.code(409).send({ error: 'action-has-no-prompt' });
    await writeMd(path.join(localDir, meta.prompt), { schema: 1 }, body.content);
    await deps.reload.reloadAgents();
    return { ok: true };
  });
}

async function readText(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return '';
  }
}
