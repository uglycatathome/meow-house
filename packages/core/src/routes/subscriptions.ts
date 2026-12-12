import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin, requireUser } from '../auth/guards.js';
import type { ConfigStore } from '../config/configStore.js';
import type { Deliverer } from '../config/deliverers.js';
import { saveSubscription, viewForAdmin, viewForOwner } from '../config/subscriptions.js';
import type { OutboxService } from '../delivery/outbox.js';
import type { DelivererRegistry } from '../plugins/deliverers.js';

const inputSchema = z.object({
  enabled: z.boolean().default(true),
  channels: z.array(z.string().min(1)).min(1),
  profile: z.string().max(2000).default(''),
  deliverer: z.string().min(1),
  /** 允许为空：自带收件人的投递器（`requiresTarget: false`）不需要地址 */
  target: z.string().default(''),
  maxItemsPerChannel: z.number().int().nonnegative().default(0),
  maxItemsTotal: z.number().int().nonnegative().default(0),
});

/**
 * 这个渠道要不要收件地址。
 *
 * 内置三种都要；插件渠道看清单里的 `deliverer.requiresTarget`。
 * 插件没装时按「要地址」处理——保存会在下面被拦下并说清原因，
 * 而不是先存进去、等投递那天才发现发不出去。
 */
function requiresTargetFor(deliverer: Deliverer, registry?: DelivererRegistry): boolean {
  if (deliverer.type !== 'plugin') return true;
  return registry?.get(deliverer.plugin)?.requiresTarget ?? true;
}

export function registerSubscriptionRoutes(
  app: FastifyInstance,
  deps: { config: ConfigStore; outbox: OutboxService; deliverers?: DelivererRegistry },
): void {
  app.get('/api/subscriptions/me', { preHandler: requireUser }, async (req) => {
    const sub = deps.config.getSubscription(req.user!.username);
    if (!sub) return null;
    return { ...viewForOwner(sub), lastDelivery: await deps.outbox.latestForUser(sub.username) };
  });

  app.put('/api/subscriptions/me', { preHandler: requireUser }, async (req) => {
    const body = inputSchema.parse(req.body);
    const deliverer = deps.config.getDeliverer(body.deliverer);
    if (deliverer?.type === 'plugin' && !deps.deliverers?.get(deliverer.plugin)) {
      throw new Error(`发送渠道 ${deliverer.id} 指向的投递器插件 ${deliverer.plugin} 没有安装`);
    }
    // 只能改自己的订阅：用户名取自会话，不从请求体读
    await saveSubscription(
      deps.config,
      { ...body, username: req.user!.username },
      { requiresTarget: deliverer ? requiresTargetFor(deliverer, deps.deliverers) : true },
    );
    return { ok: true };
  });

  app.get('/api/subscription-options', { preHandler: requireUser }, async (req) => {
    // 周报送达时刻以 site.md 为准；channels.md 里的 send_at 只是历史展示文案，
    // 改了面板不能让订阅页还写着「每周六 10:00」。
    const { weekday, hour } = deps.config.getWeeklyDelivery();
    const weeklyLabel = `每周${'日一二三四五六'[weekday]} ${String(hour).padStart(2, '0')}:00`;
    return {
      channels: deps.config
        .getChannels()
        .filter((channel) => channel.subscribable)
        .map((channel) => ({
          id: channel.id,
          title: channel.title,
          description: channel.description ?? '',
          sendAt: channel.id === 'invest-weekly' ? weeklyLabel : (channel.send_at ?? ''),
        })),
      deliverers: deps.config
        .getDeliverers()
        .filter((deliverer) => deliverer.enabled)
        .map((deliverer) => ({
          id: deliverer.id,
          type: deliverer.type,
          requiresTarget: requiresTargetFor(deliverer, deps.deliverers),
        })),
      subscription: deps.config.getSubscription(req.user!.username) ?? null,
    };
  });

  app.get('/api/subscriptions', { preHandler: requireAdmin }, async () => ({
    // 管理员看得到的投递地址是打码的；完整地址只在投递时由内核解密使用
    subscriptions: deps.config.getSubscriptions().map(viewForAdmin),
  }));

  app.get('/api/deliverers', { preHandler: requireUser }, async () => ({
    deliverers: deps.config
      .getDeliverers()
      .filter((deliverer) => deliverer.enabled)
      .map((deliverer) => ({
        id: deliverer.id,
        type: deliverer.type,
        requiresTarget: requiresTargetFor(deliverer, deps.deliverers),
      })),
  }));
}
