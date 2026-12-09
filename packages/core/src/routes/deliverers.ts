import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../auth/guards.js';
import type { ConfigStore } from '../config/configStore.js';
import type { Deliverer } from '../config/deliverers.js';
import { sendWithDeliverer } from '../delivery/senders.js';

const inputSchema = z.object({
  id: z.string().min(1),
  type: z.enum(['smtp', 'serverchan', 'webhook']),
  enabled: z.boolean().default(true),
  host: z.string().optional(),
  port: z.number().int().positive().optional(),
  secure: z.boolean().optional(),
  user: z.string().optional(),
  from: z.string().optional(),
  pass: z.string().optional(),
  sendkey: z.string().optional(),
  // 空字符串表示清除自定义地址、回退到默认接口
  baseUrl: z.union([z.literal(''), z.string().url()]).optional(),
  url: z.string().optional(),
  format: z.enum(['markdown', 'json']).optional(),
});

/**
 * 投递渠道配置。
 *
 * 三种渠道的密钥都只以密文落盘（`*_enc`），请求里传明文只在这一次内存里出现：
 * - 留空 = 沿用旧密文（面板不回显密钥，用户改别的字段时不会把 key 洗掉）
 * - 填了新值 = 重新加密覆盖
 */
export function registerDelivererRoutes(app: FastifyInstance, deps: { config: ConfigStore }): void {
  app.get('/api/config/deliverers', { preHandler: requireAdmin }, async () => ({
    deliverers: deps.config.listDeliverers(),
  }));

  app.put('/api/config/deliverers', { preHandler: requireAdmin }, async (req) => {
    const body = z.object({ deliverers: z.array(inputSchema) }).parse(req.body);
    const existing = deps.config.getDeliverers();

    const next: Deliverer[] = body.deliverers.map((input) => {
      const old = existing.find((deliverer) => deliverer.id === input.id);
      if (input.type === 'smtp') {
        const passEnc = input.pass
          ? deps.config.encrypt(input.pass)
          : old?.type === 'smtp'
            ? old.options.pass_enc
            : null;
        if (!passEnc) throw new Error(`smtp ${input.id} 缺少密码`);
        return {
          id: input.id,
          type: 'smtp',
          enabled: input.enabled,
          options: {
            host: input.host!,
            port: input.port ?? 465,
            secure: input.secure ?? true,
            user: input.user!,
            pass_enc: passEnc,
            ...(input.from ? { from: input.from } : {}),
          },
        };
      }
      if (input.type === 'serverchan') {
        const keyEnc = input.sendkey
          ? deps.config.encrypt(input.sendkey)
          : old?.type === 'serverchan'
            ? old.options.sendkey_enc
            : null;
        if (!keyEnc) throw new Error(`serverchan ${input.id} 缺少 sendkey`);
        return {
          id: input.id,
          type: 'serverchan',
          enabled: input.enabled,
          options: {
            sendkey_enc: keyEnc,
            ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
          },
        };
      }
      const urlEnc = input.url
        ? deps.config.encrypt(input.url)
        : old?.type === 'webhook'
          ? old.options.url_enc
          : null;
      if (!urlEnc) throw new Error(`webhook ${input.id} 缺少 url`);
      return {
        id: input.id,
        type: 'webhook',
        enabled: input.enabled,
        options: { url_enc: urlEnc, format: input.format ?? 'markdown' },
      };
    });

    await deps.config.saveDeliverers(next);
    return { ok: true };
  });

  /** 发一条真消息到指定地址：配置页上的「测试」按钮要能证明链路通。 */
  app.post('/api/config/test/deliverer', { preHandler: requireAdmin }, async (req) => {
    const body = z.object({ id: z.string().min(1), target: z.string().min(1) }).parse(req.body);
    await sendWithDeliverer(deps.config.resolveDeliverer(body.id), body.target, {
      title: 'meow-house 测试消息',
      markdown: '这是一条来自 meow-house 的测试消息。',
    });
    return { ok: true };
  });
}
