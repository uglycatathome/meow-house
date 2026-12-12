import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../auth/guards.js';
import type { ConfigStore } from '../config/configStore.js';
import type { Deliverer } from '../config/deliverers.js';
import type { PluginDeliveryRunner } from '../delivery/pluginDeliverer.js';
import { sendWithDeliverer } from '../delivery/senders.js';
import type { DelivererRegistry } from '../plugins/deliverers.js';

const inputSchema = z.object({
  id: z.string().min(1),
  type: z.enum(['smtp', 'serverchan', 'webhook', 'plugin']),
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
  /** type=plugin：投递器插件的清单 id */
  plugin: z.string().optional(),
  /** type=plugin：非密钥配置，原样交给插件（密钥走 config/secrets.md） */
  options: z.record(z.string()).optional(),
});

/**
 * 投递渠道配置。
 *
 * 三种内置渠道的密钥都只以密文落盘（`*_enc`），请求里传明文只在这一次内存里出现：
 * - 留空 = 沿用旧密文（面板不回显密钥，用户改别的字段时不会把 key 洗掉）
 * - 填了新值 = 重新加密覆盖
 *
 * `type: 'plugin'` 的渠道由投递器插件发送：`options` 是**非密钥**配置，
 * 密钥让插件用 `secret:` 读——宿主不替第三方插件存明文密钥。
 */
export function registerDelivererRoutes(
  app: FastifyInstance,
  deps: {
    config: ConfigStore;
    deliverers?: DelivererRegistry;
    pluginDeliverer?: PluginDeliveryRunner;
  },
): void {
  app.get('/api/config/deliverers', { preHandler: requireAdmin }, async () => ({
    deliverers: deps.config.listDeliverers(),
    // 控制台的「插件」下拉只该看到真装了的投递器；坏清单单独列出来
    plugins:
      deps.deliverers?.list().map((plugin) => ({
        id: plugin.id,
        name: plugin.name,
        version: plugin.version,
        requiresTarget: plugin.requiresTarget,
        permissions: plugin.permissions,
      })) ?? [],
    pluginErrors: deps.deliverers?.errorList() ?? [],
  }));

  app.put('/api/config/deliverers', { preHandler: requireAdmin }, async (req) => {
    const body = z.object({ deliverers: z.array(inputSchema) }).parse(req.body);
    const existing = deps.config.getDeliverers();

    const next: Deliverer[] = body.deliverers.map((input) => {
      const old = existing.find((deliverer) => deliverer.id === input.id);
      if (input.type === 'plugin') {
        if (!input.plugin) throw new Error(`plugin 渠道 ${input.id} 缺少 plugin 字段`);
        return {
          id: input.id,
          type: 'plugin',
          enabled: input.enabled,
          plugin: input.plugin,
          options: input.options ?? {},
        };
      }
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
    // target 允许为空：`requiresTarget: false` 的渠道自带收件人，测试时不必编一个地址
    const body = z.object({ id: z.string().min(1), target: z.string().optional() }).parse(req.body);
    const deliverer = deps.config.resolveDeliverer(body.id);
    const target = body.target ?? '';
    if (deliverer.type === 'plugin') {
      const plugin = deps.deliverers?.get(deliverer.plugin);
      if (plugin?.requiresTarget && target.trim().length === 0) {
        throw new Error(`渠道 ${deliverer.id} 需要测试目标地址`);
      }
    }
    await sendWithDeliverer(
      deliverer,
      target,
      {
        title: 'meow-house 测试消息',
        markdown: '这是一条来自 meow-house 的测试消息。',
      },
      {
        plugin: async (pluginDeliverer, pluginTarget, message) => {
          if (!deps.pluginDeliverer) throw new Error('投递器插件运行时没有接上（装配漏了）');
          await deps.pluginDeliverer.send(pluginDeliverer, pluginTarget, message);
        },
      },
    );
    return { ok: true };
  });
}
