import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ActionLibrary } from '../agents/actions.js';
import type { AgentRegistry } from '../agents/registry.js';
import { requireAdmin } from '../auth/guards.js';
import { writeMd } from '../lib/mdFile.js';
import type { ReloadCoordinator } from '../runtime/reload.js';

const bodySchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/),
  name: z.string().min(1),
  description: z.string().optional(),
  room: z.enum(['living-room', 'kitchen', 'news-house', 'data-house', 'training-house', 'config-house']),
  params: z.array(z.any()).default([]),
  io: z.object({ read: z.array(z.string()).default([]), write: z.array(z.string()).default([]) }),
  ai: z
    .object({
      model: z.string().optional(),
      temperature: z.number().min(0).max(2).optional(),
      maxTokens: z.number().int().positive().optional(),
    })
    .nullable()
    .default(null),
  onError: z.enum(['stop', 'continue']).default('stop'),
  prompt: z.string().min(1),
});

/**
 * action 库的读写。
 *
 * 面板上新建的 action 只有 prompt（没有脚本）：这一步是「先写提示词试试」，
 * 真要执行还得有脚本，所以在列表里把 `hasScript` 一起返回，界面能标出「只说不做」。
 */
export function registerActionRoutes(
  app: FastifyInstance,
  deps: {
    /** 某个动作插件所在的绝对目录（P9 起由扫描结果回答） */
    actionDir: (id: string) => string | undefined;
    /** 新建动作写进哪个根（有外挂就写外挂，否则内置） */
    writableDir: string;
    library: ActionLibrary;
    registry: AgentRegistry;
    reload: ReloadCoordinator;
  },
): void {
  /** 已存在的动作必须按它自己的目录读写；找不到就是装配出了问题，别拼路径兜底。 */
  const dirOf = (id: string): string => {
    const dir = deps.actionDir(id);
    if (!dir) throw new Error(`找不到动作 ${id} 的插件目录`);
    return dir;
  };

  app.get('/api/actions', { preHandler: requireAdmin }, async () => {
    // 引用/副本计数：删 action 之前先看有没有别的猫在用，界面据此决定要不要拦
    const usage = new Map<string, { referenced: number; copied: number }>();
    for (const agent of deps.registry.list()) {
      for (const instance of agent.actions) {
        const row = usage.get(instance.id) ?? { referenced: 0, copied: 0 };
        if (instance.mode === 'copy') row.copied += 1;
        else row.referenced += 1;
        usage.set(instance.id, row);
      }
    }
    return {
      actions: await Promise.all(
        deps.library.list().map(async (meta) => {
          const dir = dirOf(meta.id);
          return {
            ...meta,
            script: meta.script ? await readFile(path.join(dir, meta.script), 'utf8') : null,
            prompt: meta.prompt ? await readFile(path.join(dir, meta.prompt), 'utf8') : null,
            usage: usage.get(meta.id) ?? { referenced: 0, copied: 0 },
          };
        }),
      ),
      errors: deps.library.errorsList(),
    };
  });

  app.post('/api/actions', { preHandler: requireAdmin }, async (req, reply) => {
    const body = bodySchema.parse(req.body);
    // 新建写「可写的那个根」：内置插件在镜像里通常只读，硬往里写会变成一次 500
    const dir = path.join(deps.writableDir, body.id);
    try {
      await access(path.join(dir, 'action.md'));
      return reply.code(409).send({ error: 'action-exists' });
    } catch {
      // 不存在，继续
    }
    await writeMd(path.join(dir, 'action.md'), {
      schema: 1,
      id: body.id,
      name: body.name,
      ...(body.description ? { description: body.description } : {}),
      room: body.room,
      params: body.params,
      io: body.io,
      ai: body.ai,
      onError: body.onError,
      script: null,
      prompt: 'prompt.md',
    });
    await writeMd(path.join(dir, 'prompt.md'), { schema: 1 }, body.prompt);
    await deps.reload.reloadActions();
    return reply.code(201).send({ id: body.id });
  });

  app.put('/api/actions/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = bodySchema.omit({ id: true }).parse(req.body);
    const meta = deps.library.get(id);
    if (!meta) return reply.code(404).send({ error: 'not-found' });
    const dir = dirOf(id);
    await writeMd(path.join(dir, 'action.md'), {
      ...meta,
      name: body.name,
      ...(body.description ? { description: body.description } : {}),
      room: body.room,
      params: body.params,
      io: body.io,
      ai: body.ai,
      onError: body.onError,
      prompt: 'prompt.md',
      // 脚本是文件，不在面板里改；这里必须原样保留，否则一次改名就把执行入口洗掉了
      script: meta.script,
    });
    if (meta.prompt) {
      await writeMd(path.join(dir, meta.prompt), { schema: 1 }, body.prompt);
    }
    await deps.reload.reloadActions();
    return { ok: true };
  });
}
