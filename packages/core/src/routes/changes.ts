import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../auth/guards.js';
import { ChangeError } from '../changes/guard.js';
import type { ChangeService } from '../changes/service.js';
import type { ChangeScope, ChangeStatus } from '../changes/types.js';

/**
 * 变更审核。`ChangeError` 自带状态码，统一由 `sendError` 翻成 HTTP；
 * 其它异常照旧抛出去给全局错误处理（说明是真的代码问题，不是业务回绝）。
 */
export function registerChangeRoutes(app: FastifyInstance, deps: { changes: ChangeService }): void {
  app.get('/api/admin/changes', { preHandler: requireAdmin }, async (req) => {
    const query = z
      .object({
        status: z.enum(['proposed', 'applied', 'rejected', 'failed', 'rolled-back']).optional(),
        scope: z.enum(['agent', 'shared']).optional(),
        target: z.string().optional(),
        limit: z.coerce.number().int().positive().max(200).optional(),
      })
      .parse(req.query);
    return {
      changes: await deps.changes.list(query as { scope?: ChangeScope; status?: ChangeStatus; target?: string; limit?: number }),
    };
  });

  app.get('/api/admin/changes/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const change = await deps.changes.get(id);
      const contents = [];
      for (const file of change.files) {
        const pair = await deps.changes.readFileContent(id, file.path);
        contents.push({ path: file.path, ...pair });
      }
      const impacted = change.scope === 'shared' ? await deps.changes.impacted(change.target) : undefined;
      return { change, contents, ...(impacted ? { impacted } : {}) };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/admin/changes/:id/approve', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return { change: await deps.changes.apply(id, req.user!.username) };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/admin/changes/:id/reject', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({ note: z.string().max(2000).default('') }).parse(req.body ?? {});
    try {
      return { change: await deps.changes.reject(id, req.user!.username, body.note) };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/admin/changes/:id/rollback', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return { change: await deps.changes.rollback(id, req.user!.username) };
    } catch (error) {
      return sendError(reply, error);
    }
  });
}

function sendError(reply: { code: (status: number) => { send: (body: unknown) => unknown } }, error: unknown) {
  if (error instanceof ChangeError) {
    return reply.code(error.statusCode).send({ error: error.code, message: error.message });
  }
  throw error;
}
