import { z } from 'zod';

/**
 * `config/deliverers.md`：一个投递渠道 = 一条配置。
 *
 * `options` 里带 `*_enc` 的字段都是密文（见 secrets.ts），`format` 只对 webhook 有意义。
 * 具体的发送实现是 deliverer 插件（二期），内核这里只负责「配置文件 → 可用于发送的参数」。
 */

const smtpSchema = z.object({
  id: z.string().min(1),
  type: z.literal('smtp'),
  enabled: z.boolean().default(true),
  options: z.object({
    host: z.string().min(1),
    port: z.number().int().positive().default(465),
    secure: z.boolean().default(true),
    user: z.string().min(1),
    pass_enc: z.string().min(1),
    from: z.string().optional(),
  }),
});

const serverchanSchema = z.object({
  id: z.string().min(1),
  type: z.literal('serverchan'),
  enabled: z.boolean().default(true),
  options: z.object({
    sendkey_enc: z.string().min(1),
    /** 私有部署/离线测试时的接口根地址，默认 https://sctapi.ftqq.com */
    baseUrl: z.string().url().optional(),
  }),
});

const webhookSchema = z.object({
  id: z.string().min(1),
  type: z.literal('webhook'),
  enabled: z.boolean().default(true),
  options: z.object({
    url_enc: z.string().min(1),
    format: z.enum(['markdown', 'json']).default('markdown'),
  }),
});

export const delivererSchema = z.discriminatedUnion('type', [
  smtpSchema,
  serverchanSchema,
  webhookSchema,
]);

export type Deliverer = z.infer<typeof delivererSchema>;

export const deliverersFileSchema = z.object({
  schema: z.literal(1),
  kind: z.literal('deliverers'),
  deliverers: z.array(delivererSchema).default([]),
});

/**
 * 解密后的渠道参数：密文字段已换成明文，其余保持原样。
 *
 * 投递层（P1 第 3 段）只依赖这个形状，不 import ConfigStore —— 这样 sender 的
 * 单测不需要造一份配置，也不会因为配置改动连带编译整个投递链。
 */
export type ResolvedDeliverer =
  | {
      id: string;
      type: 'smtp';
      enabled: true;
      options: {
        host: string;
        port: number;
        secure: boolean;
        user: string;
        from?: string;
        pass: string;
      };
    }
  | { id: string; type: 'serverchan'; enabled: true; options: { sendkey: string; baseUrl?: string } }
  | {
      id: string;
      type: 'webhook';
      enabled: true;
      options: { url: string; format: 'markdown' | 'json' };
    };
