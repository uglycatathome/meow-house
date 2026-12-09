import { z } from 'zod';

/**
 * `config/*.md` 的 schema 1 校验。
 *
 * 硬约束：字段名与取值必须与老仓一致 —— `config/` 是双仓共享的产物，
 * 新内核要能直接读老仓的本子（只读挂载验证 / 蓝绿切换）。改字段 = 改格式，
 * 不在 P1 范围内。
 *
 * 注意 YAML 解析后的两个坑：
 * 1. 未加引号的 `2026-01-01T00:00:00.000Z` 会被解析成 Date，故 created_at 先做预处理；
 * 2. 空行上的 `key:` 是 null，不是空字符串，所以可省字段一律 `.optional()` 而不是 `.default('')`。
 */

export const channelSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  /** 记录放在 data/ 的哪个区。决定谁能写、保留多久。 */
  zone: z.enum(['inbox', 'channels', 'outbox', 'sent', 'archive']),
  retention: z.enum(['short', 'normal', 'forever']),
  subscribable: z.boolean().optional(),
  /** 自动送达时刻的人类可读写法（如「每天 08:00」）。**仅用于界面展示**，
   *  真实调度在 site.md 的 delivery 里。两者改动时必须一起改。 */
  send_at: z.string().optional(),
});

export const channelsFileSchema = z.object({
  schema: z.literal(1),
  kind: z.literal('channels'),
  channels: z.array(channelSchema).min(1),
});

export const providerSchema = z.object({
  id: z.string().min(1),
  base_url: z.string().url(),
  api_key_enc: z.string().min(1),
  default_model: z.string().min(1),
  enabled: z.boolean().default(true),
  limits: z
    .object({
      rpm: z.number().int().positive().default(60),
      timeoutSec: z.number().int().positive().default(120),
      /**
       * 每百万 token 的单价（美元）。**没配就是 0，预算闸不生效**——
       * 与其编一个假单价，不如承认「算不出钱」，账本照样记 token。
       * 两项目都配了，AiService 才能把月度预算闸落到实处。
       */
      inputUsdPerMillion: z.number().nonnegative().default(0),
      outputUsdPerMillion: z.number().nonnegative().default(0),
    })
    .default({ rpm: 60, timeoutSec: 120, inputUsdPerMillion: 0, outputUsdPerMillion: 0 }),
});

export const providersFileSchema = z.object({
  schema: z.literal(1),
  kind: z.literal('providers'),
  providers: z.array(providerSchema).min(1),
});

/**
 * 三种抓取通道（P1 只搬数据/配置，抓取实现属 action 插件，P2 起）：
 * - rss / atom：拉 XML
 * - web_list：没有 RSS 的站点，抓栏目列表页，只认 URL 里内嵌日期的 <a> 链接
 * - jsonapi：官方检索接口，按点号路径取数组（如 searchVO.listVO）
 */
export const sourceSchema = z
  .object({
    id: z.string().min(1),
    type: z.enum(['rss', 'atom', 'jsonapi', 'web_list']).default('rss'),
    /** 界面上显示的名字；缺省时用 id。老仓没有这个字段，属于可选的新增元数据。 */
    title: z.string().optional(),
    /** rss / atom / jsonapi 用；web_list 可改用 list_url */
    url: z.string().url().optional(),
    channel: z.string().min(1),
    enabled: z.boolean().default(true),
    interval: z.string().optional(),
    tags: z.array(z.string()).default([]),
    options: z.record(z.unknown()).default({}),

    /** web_list：列表页地址，缺省回落到 url */
    list_url: z.string().url().optional(),
    /** web_list：匹配链接的日期正则，第 1~3 组须为年/月/日 */
    link_pattern: z.string().optional(),
    /** web_list：标题白词，命中任一才收录 */
    title_include: z.array(z.string()).default([]),

    /** jsonapi：条目数组的点号路径，默认 searchVO.listVO */
    items_path: z.string().optional(),
    /** jsonapi：字段名映射 */
    title_field: z.string().optional(),
    url_field: z.string().optional(),
    time_field: z.string().optional(),
    org_field: z.string().optional(),
    /** jsonapi / web_list：额外请求头（如 Referer） */
    headers: z.record(z.string()).optional(),

    /** 时效窗口天数，缺省由抓取方按 1 天处理 */
    max_age_days: z.number().positive().optional(),
    /** 单源最多取几条 */
    max_items: z.number().int().positive().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.type === 'web_list') {
      if (!value.list_url && !value.url) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'web_list 源必须提供 list_url 或 url' });
      }
      return;
    }
    if (!value.url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${value.type} 源必须提供 url` });
    }
  });

export const sourcesFileSchema = z.object({
  schema: z.literal(1),
  kind: z.literal('sources'),
  sources: z.array(sourceSchema),
});

/**
 * 用户的唯一键是 `username`（不是 `id`）。订阅、审计、日志归属都用它，
 * 改成别的键会让老 `config/` 全部失效。
 */
export const userSchema = z.object({
  username: z.string().min(1),
  display_name: z.string().min(1),
  role: z.enum(['admin', 'member']),
  /** 散列后的值，不是明文密码。 */
  password: z.string().min(1),
  status: z.enum(['active', 'disabled']).default('active'),
  created_at: z.preprocess(
    (value) => (value instanceof Date ? value.toISOString() : value),
    z.string().min(1),
  ),
});

export const usersFileSchema = z.object({
  schema: z.literal(1),
  kind: z.literal('users'),
  users: z.array(userSchema),
});

export const siteFileSchema = z.object({
  schema: z.literal(1),
  kind: z.literal('site'),
  site: z.object({
    name: z.string().min(1),
    timezone: z.string().default('Asia/Shanghai'),
    locale: z.string().default('zh-CN'),
  }),
  runtime: z
    .object({
      maxConcurrentAgents: z.number().int().positive().default(3),
      defaultTimeoutSec: z.number().int().positive().default(300),
      aiMonthlyBudgetUsd: z.number().nonnegative().default(5),
    })
    .default({ maxConcurrentAgents: 3, defaultTimeoutSec: 300, aiMonthlyBudgetUsd: 5 }),
  /** 送达时刻：都是 site.timezone 的本地时刻。daily 是日报，weekly 是周报；
   *  这是「订阅成立后」仅有的两次定时投递，不另挂固定 cron。改完 reload 生效。 */
  delivery: z
    .object({
      daily: z
        .object({
          hour: z.number().int().min(0).max(23).default(8),
          minute: z.number().int().min(0).max(59).default(0),
        })
        .default({ hour: 8, minute: 0 }),
      weekly: z
        .object({
          weekday: z.number().int().min(0).max(6).default(6),
          hour: z.number().int().min(0).max(23).default(10),
        })
        .default({ weekday: 6, hour: 10 }),
    })
    .default({ daily: { hour: 8, minute: 0 }, weekly: { weekday: 6, hour: 10 } }),
  /** 记账口径：3D 小屋的账房要显示服务器月租，写在这里比写死在页面里可靠。
   *  没配就是 0，界面显示「未记账」，不编数字。 */
  ops: z
    .object({
      serverMonthlyCostCny: z.number().nonnegative().default(0),
      serverNote: z.string().default(''),
    })
    .default({ serverMonthlyCostCny: 0, serverNote: '' }),
});

export type ChannelConfig = z.infer<typeof channelSchema>;
export type ProviderConfig = z.infer<typeof providerSchema>;
export type SourceConfig = z.infer<typeof sourceSchema>;
export type UserConfig = z.infer<typeof userSchema>;
export type SiteConfig = z.infer<typeof siteFileSchema>;
