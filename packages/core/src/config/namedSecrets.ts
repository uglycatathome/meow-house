import { z } from 'zod';
import { SECRET_NAME_PATTERN } from '@meow-house/sdk';

/**
 * `config/secrets.md`：**房主显式登记**的命名密钥，供 `secret:<名字>` 权限读取。
 *
 * ## 为什么是另一个本子，而不是复用 providers.md / deliverers.md 里的密文
 *
 * 那两处确实已经有密文，而且内核自己解密——但它们是「内核替房主做事」的凭据：
 *
 * | 密文 | 内核用它做什么 | 插件已有的正当途径 |
 * | --- | --- | --- |
 * | provider 的 `api_key` | 替猫花钱调模型 | `ai:call`（配额、账本、预算闸都在中间） |
 * | 投递器的 `pass` / `sendkey` / `url` | 把队列里的信真送出去 | `outbox:deliver`（走队列，留记录） |
 *
 * 一旦把明文交给插件，这两条中间层就作废了：拿到 provider key 的插件可以绕开配额与
 * 账本直接打模型；拿到 SMTP 口令的插件可以绕开队列直接发任何东西。所以
 * **`secret:` 只指这个本子里的名字**——它存在的唯一理由就是「房主愿意给某只插件看」，
 * 与「内核自己要用的凭据」在物理上分开。
 *
 * ## 名字的合法形状由 SDK 定义一次
 *
 * `SECRET_NAME_PATTERN` 在 `packages/sdk/src/permissions.ts`：那边用它判断清单里的
 * `secret:<名字>` 读不读得懂，这边用它判断一个名字登不登记得起。两处必须同一个正则——
 * 分开写的话，会出现「清单校验通过、运行时永远匹配不上」的那种静默失败。
 */

/** 名字上限：够长到能写清用途，又不至于把清单/日志撑爆。 */
const NAME_MAX = 64;

export const namedSecretSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(NAME_MAX)
    .regex(SECRET_NAME_PATTERN, '只能用小写字母、数字与 . _ -，且以字母或数字开头'),
  /** 密文（格式见 `secrets.ts`：`v1:<base64(iv|tag|ciphertext)>`）。**明文永不落盘。** */
  value_enc: z.string().min(1),
  /** 给房主自己看的备注：这把钥匙是做什么的、在哪申请。不给插件看。 */
  note: z.string().optional(),
});

export type NamedSecret = z.infer<typeof namedSecretSchema>;

export const namedSecretsFileSchema = z
  .object({
    schema: z.literal(1),
    kind: z.literal('secrets'),
    // 空数组是正常状态（没登记过任何密钥），所以不像 channels/providers 那样 min(1)
    secrets: z.array(namedSecretSchema).default([]),
  })
  .superRefine((value, ctx) => {
    // 重名 = 同一个权限串指向两把钥匙，`find` 取第一条，另一条永远不会生效。
    // 这种「写了但没生效」的错必须在校验期报出来。
    const seen = new Set<string>();
    value.secrets.forEach((secret, index) => {
      if (seen.has(secret.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['secrets', index, 'name'],
          message: `密钥名重复：${secret.name}`,
        });
      }
      seen.add(secret.name);
    });
  });

export type NamedSecretsFile = z.infer<typeof namedSecretsFileSchema>;

/**
 * 「这个名字没有登记」——与「解不开」分开：
 * - 前者是房主还没配（404，插件作者照着文案去问房主）；
 * - 后者是密文/主密钥不对（配置问题，不该让插件以为是自己的错）。
 */
export class SecretNotFoundError extends Error {
  readonly code = 'secret-not-found';

  constructor(readonly secretName: string) {
    super(`密钥 ${secretName} 尚未在 config/secrets.md 里登记（房主可在控制台「密钥」页添加）`);
  }
}
