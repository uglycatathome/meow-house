import { z } from 'zod';

/**
 * `config/deliverers.md`：一个投递渠道 = 一条配置。
 *
 * 三种内置渠道（smtp / serverchan / webhook）的参数带 `*_enc` 密文（见 secrets.ts）；
 * `type: plugin` 的渠道交给投递器插件发送，`options` 只放非密钥配置。
 * 内核这里只负责「配置文件 → 可用于发送的参数」。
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

/**
 * 投递器插件（二期起的新渠道）。
 *
 * `options` 是**非密钥**配置（频道名、模板 id 之类），原样交给插件；
 * 密钥一律走 `config/secrets.md` + 插件的 `secret:` 权限——宿主不替第三方插件
 * 存明文密钥，也不假装 `options` 里的东西是安全的。
 */
const pluginSchema = z.object({
  id: z.string().min(1),
  type: z.literal('plugin'),
  enabled: z.boolean().default(true),
  /** 插件的清单 id（`kind: 'deliverer'`） */
  plugin: z.string().min(1),
  options: z.record(z.string()).default({}),
});

export const delivererSchema = z.discriminatedUnion('type', [
  smtpSchema,
  serverchanSchema,
  webhookSchema,
  pluginSchema,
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
    }
  | {
      id: string;
      type: 'plugin';
      enabled: true;
      /** 投递器插件的 id */
      plugin: string;
      /** 非密钥配置，原样交给插件 */
      options: Record<string, string>;
    };
