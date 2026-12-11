import { z } from 'zod';
import { SCENE_ROOMS } from '@meow-house/sdk';

/**
 * 猫与 action 的定义校验。
 *
 * 两个 schema 的 `schema` 版本号是**文件格式**，不是产品版本：
 * `agent.md` 是 3，`action.md` 是 1。老仓 `agents/`、`actions/` 里全是这两个数字，
 * 改数字等于让所有既有定义加载失败。P2 换成插件清单时，这一层会被加壳而不是替换。
 */

export const roomSchema = z.enum([
  'living-room',
  'kitchen',
  'news-house',
  'data-house',
  'training-house',
  'config-house',
]);

const paramSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.enum(['string', 'number', 'boolean', 'channel', 'sources', 'select']),
  required: z.boolean().optional(),
  default: z.unknown().optional(),
  options: z.array(z.string()).optional(),
});

export const actionSchema = z
  .object({
    schema: z.literal(1),
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().optional(),
    room: roomSchema,
    params: z.array(paramSchema).default([]),
    io: z.object({
      read: z.array(z.string()).default([]),
      write: z.array(z.string()).default([]),
    }),
    ai: z
      .object({
        model: z.string().optional(),
        temperature: z.number().min(0).max(2).optional(),
        maxTokens: z.number().int().positive().optional(),
      })
      .strict()
      .nullable()
      .default(null),
    onError: z.enum(['stop', 'continue']).default('stop'),
    script: z.string().min(1).nullable().default(null),
    prompt: z.string().min(1).nullable().default(null),
  })
  .strict()
  .refine((value) => value.script !== null || value.prompt !== null, {
    message: 'script 与 prompt 至少要有一个',
  });

export const agentSchema = z.object({
  schema: z.literal(3),
  id: z.string().min(1),
  cat: z.object({
    name: z.string().min(1),
    role: z.string().min(1),
    breed: z.string().min(1),
    // 3D 小屋直接吃这两个色值，缺了猫就成了灰的，所以不给默认值
    palette: z.object({ coat: z.string(), accent: z.string() }),
  }),
  triggers: z
    .array(z.object({ cron: z.string().optional(), event: z.string().optional(), manual: z.boolean().optional() }))
    .min(1),
  limits: z
    .object({
      timeoutSec: z.number().int().positive().default(300),
      retries: z.number().int().min(0).default(1),
      maxConcurrent: z.number().int().positive().default(1),
      misfire: z.enum(['skip', 'run_once']).default('skip'),
      // 下面三项可选，缺省 = 沿用老行为（token 不限、输出 8MB、内存不限）。
      // 写死默认值会悄悄改变已上线猫的行为，加配额这件事必须显式。
      maxTokens: z.number().int().positive().optional(),
      maxOutputBytes: z.number().int().positive().optional(),
      maxMemoryBytes: z.number().int().positive().optional(),
    })
    .default({ timeoutSec: 300, retries: 1, maxConcurrent: 1, misfire: 'skip' }),
  ai: z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
    temperature: z.number().min(0).max(2).default(0.3),
  }),
  io: z.object({ read: z.array(z.string()).default([]), write: z.array(z.string()).default([]) }),
  actions: z
    .array(
      z.object({
        id: z.string().min(1),
        mode: z.enum(['reference', 'copy']).default('reference'),
        params: z.record(z.unknown()).default({}),
        ai: z
          .object({
            provider: z.string().optional(),
            model: z.string().optional(),
            temperature: z.number().min(0).max(2).optional(),
            maxTokens: z.number().int().positive().optional(),
          })
          .optional(),
      }),
    )
    .min(1),
  /**
   * 猫在 3D 小屋里的自我介绍（apiVersion 2 起由插件自带，见 SDK 的 PluginCopy）。
   * 写在这里而不是 `web/cat-copy.js`：一只猫的自我介绍属于它自己，
   * 换一座小屋就该跟着走，而不是要求房主改宿主的文件。
   */
  copy: z
    .object({
      room: z
        .string()
        .refine((value) => (SCENE_ROOMS as readonly string[]).includes(value), {
          message: `必须是场景房间代号之一：${SCENE_ROOMS.join(' / ')}`,
        })
        .optional(),
      greeting: z.string().min(1).optional(),
      intro: z.string().min(1).optional(),
    })
    .optional(),
  capabilities: z
    .object({
      inspectAgents: z.array(z.string()).optional(),
      triggerAgents: z.array(z.string()).optional(),
      proposeChanges: z.array(z.string()).optional(),
    })
    .optional(),
  locale: z.string().optional(),
});
