import { z } from 'zod';
import type { ConfigStore } from './configStore.js';

/**
 * `config/subscriptions.md`：一条 = 一个订阅者。
 *
 * 唯一键是 `username`（与 users 一致）。`maxItemsPerChannel` / `maxItemsTotal`
 * 默认 0 = 不限：默认把时间窗内去重归档后的全部候选送出去，只有显式给正数时才
 * 当「安全阀」截断（应急用），不要拿它当日常治空的开关。
 */
export const subscriptionSchema = z.object({
  username: z.string().min(1),
  enabled: z.boolean().default(true),
  channels: z.array(z.string().min(1)).min(1),
  profile: z.string().max(2000).default(''),
  deliverer: z.string().min(1),
  /**
   * 收件地址。**允许为空**：`requiresTarget: false` 的投递器插件自带收件人
   * （固定群机器人）。是否需要由 `saveSubscription` 按渠道判断，不在 schema 里一刀切。
   */
  target: z.string().default(''),
  maxItemsPerChannel: z.number().int().nonnegative().default(0),
  maxItemsTotal: z.number().int().nonnegative().default(0),
});

export type Subscription = z.infer<typeof subscriptionSchema>;

export const subscriptionsFileSchema = z.object({
  schema: z.literal(1),
  kind: z.literal('subscriptions'),
  subscriptions: z.array(subscriptionSchema).default([]),
});

/** 给管理端看的 target：邮箱留首字母与域名，其余留头尾各 4 位。 */
export function maskTarget(target: string): string {
  // 自带收件人的渠道（requiresTarget: false）本来就没有地址，别显示成 `***`
  if (!target) return '';
  if (target.includes('@')) {
    const [name, domain] = target.split('@');
    return `${name!.slice(0, 1)}***@${domain}`;
  }
  if (target.length <= 8) return `${target.slice(0, 2)}***`;
  return `${target.slice(0, 4)}***${target.slice(-4)}`;
}

/** 本人看待自己的订阅：原样返回（他本来就知道自己的地址）。 */
export function viewForOwner(sub: Subscription): Subscription {
  return { ...sub };
}

/** 管理端看别人的订阅：target 打码，profile 不返回（画像属于个人信息）。 */
export function viewForAdmin(sub: Subscription) {
  return {
    username: sub.username,
    enabled: sub.enabled,
    channels: sub.channels,
    deliverer: sub.deliverer,
    target: maskTarget(sub.target),
    maxItemsPerChannel: sub.maxItemsPerChannel,
    maxItemsTotal: sub.maxItemsTotal,
  };
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * 写入一条订阅：先校验频道与渠道存在，再落盘。
 * 只有 SMTP 会真的把 target 当收件地址，其余渠道的 target 仅作标记。
 *
 * `requiresTarget` 由调用方按渠道算：内置三种渠道与「需要地址」的投递器插件
 * 必须给非空 target；`requiresTarget: false` 的插件渠道允许留空。
 */
export async function saveSubscription(
  store: ConfigStore,
  input: Subscription,
  options: { requiresTarget?: boolean } = {},
): Promise<void> {
  const parsed = subscriptionSchema.parse(input);
  for (const channel of parsed.channels) {
    if (!store.getChannel(channel)) throw new Error(`不存在的频道: ${channel}`);
  }
  const deliverer = store.getDeliverer(parsed.deliverer);
  if (!deliverer) throw new Error(`不存在的发送渠道: ${parsed.deliverer}`);
  if (deliverer.type === 'smtp' && !EMAIL_PATTERN.test(parsed.target)) {
    throw new Error(`目标地址必须是邮箱: ${parsed.target}`);
  }
  if ((options.requiresTarget ?? true) && !parsed.target.trim()) {
    throw new Error(`发送渠道 ${deliverer.id} 需要收件地址，不能留空`);
  }
  const others = store.getSubscriptions().filter((s) => s.username !== parsed.username);
  await store.saveSubscriptions([...others, parsed]);
}
