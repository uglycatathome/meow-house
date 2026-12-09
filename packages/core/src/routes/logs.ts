import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../auth/guards.js';
import { localDate, type LogStore } from '../logs/store.js';

const querySchema = z.object({
  since: z.string().optional(),
  until: z.string().optional(),
  type: z.string().optional(),
  agent: z.string().optional(),
  level: z.enum(['info', 'warn', 'error']).optional(),
  limit: z.coerce.number().int().positive().max(1000).optional(),
});

const summarySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export function registerLogRoutes(app: FastifyInstance, deps: { logStore: LogStore }): void {
  app.get('/api/admin/logs', { preHandler: requireAdmin }, async (req) => {
    const query = querySchema.parse(req.query);
    return { logs: await deps.logStore.query(query) };
  });

  app.get('/api/admin/logs/summary', { preHandler: requireAdmin }, async (req) => {
    const { date } = summarySchema.parse(req.query);
    // 不给日期就取「昨天」：摘要都是事后看，当天的还没过完，意义不大
    const target = date ?? localDate(new Date(Date.now() - 24 * 3600 * 1000));
    return { date: target, summary: await deps.logStore.summary(target) };
  });
}
