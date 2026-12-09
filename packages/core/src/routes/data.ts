import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DataService } from '../data/dataService.js';
import type { Zone } from '../types.js';

/**
 * 记录读取。**会员只能看 `channels`（成品频道）**：
 * `inbox` 是抓取缓冲区、`outbox`/`sent` 里有投递目标，都不该出现在访客视角里。
 * 这条判断在服务端做，不靠前端不请求。
 */
export function registerDataRoutes(app: FastifyInstance, deps: { data: DataService }): void {
  app.get('/api/data', async (req, reply) => {
    const query = z
      .object({
        zone: z.enum(['inbox', 'channels', 'outbox', 'sent', 'archive']).default('channels'),
        channel: z.string().optional(),
        limit: z.coerce.number().int().positive().max(200).default(50),
      })
      .parse(req.query);

    if (req.user?.role !== 'admin' && query.zone !== 'channels') {
      return reply.code(403).send({ error: 'forbidden' });
    }
    const records = await deps.data.list({
      zone: query.zone as Zone,
      channel: query.channel,
      limit: query.limit,
    });
    return { records };
  });

  app.get('/api/data/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const record = await deps.data.getById(id);
    if (!record) return reply.code(404).send({ error: 'not-found' });
    if (req.user?.role !== 'admin' && record.zone !== 'channels') {
      return reply.code(403).send({ error: 'forbidden' });
    }
    return { record };
  });
}
