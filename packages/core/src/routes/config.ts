import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../auth/guards.js';
import type { ConfigStore } from '../config/configStore.js';
/**
 * 口径与插件一致：`parseFeed` 只有 SDK 一份实现（§12 的决定），内核不另写一个。
 *
 * 这里走**相对路径**而不是裸包名 `@meow-house/sdk`：四个工作区包的 `exports`
 * 目前都指向 TS 源码，`node dist/...` 跑到这里会解析到 `.ts` 而报 ERR_MODULE_NOT_FOUND。
 * P6 打包时把 `exports` 指向构建产物，这里再换回裸包名。
 */
import { parseFeed } from '@meow-house/sdk';
import type { ReloadCoordinator } from '../runtime/reload.js';

/**
 * 配置读写。**每次写都紧接着 `reloadConfig()`**：
 * 面板改完当场生效（含动态 cron 重建），用户不用再重启一次才看见效果。
 */
export function registerConfigRoutes(
  app: FastifyInstance,
  deps: { config: ConfigStore; reload: ReloadCoordinator },
): void {
  const preHandler = requireAdmin;

  app.get('/api/config/status', { preHandler }, async () => deps.reload.status());

  app.get('/api/config/history/:kind', { preHandler }, async (req) => {
    const { kind } = req.params as { kind: string };
    return { files: await deps.config.history(kind) };
  });

  app.post('/api/config/restore', { preHandler }, async (req) => {
    const body = z.object({ kind: z.string().min(1), file: z.string().min(1) }).parse(req.body);
    await deps.config.restore(body.kind, body.file);
    await deps.reload.reloadConfig();
    return { ok: true };
  });

  app.get('/api/config/providers', { preHandler }, async () => ({
    providers: deps.config.listProviders().map((provider) => ({
      id: provider.id,
      base_url: provider.base_url,
      default_model: provider.default_model,
      enabled: provider.enabled,
      limits: provider.limits,
      apiKeyMasked: provider.apiKeyMasked,
    })),
  }));

  app.get('/api/config/sources', { preHandler }, async () => ({ sources: deps.config.getSourcesRaw() }));

  app.get('/api/config/channels', { preHandler }, async () => ({ channels: deps.config.getChannels() }));

  app.get('/api/config/site', { preHandler }, async () => deps.config.getSite());

  /**
   * 命名密钥（插件用 `secret:<名字>` 读的那一本）。
   *
   * 列表只回掩码：**明文只往插件那边走一次**，面板永远拿不到全值——
   * 否则「谁能看密钥」就从「插件声明 + 房主登记」退化成「谁有后台账号」。
   */
  app.get('/api/config/secrets', { preHandler }, async () => ({
    secrets: deps.config.listNamedSecrets(),
  }));

  app.put('/api/config/secrets', { preHandler }, async (req) => {
    const body = z
      .object({
        secrets: z.array(
          z.object({
            name: z.string().min(1),
            // 留空 = 沿用旧密文（与 provider 的 api_key 同一条约定）
            value: z.string().optional(),
            note: z.string().optional(),
          }),
        ),
      })
      .parse(req.body);
    await deps.config.saveNamedSecrets(body.secrets);
    await deps.reload.reloadConfig();
    return { ok: true };
  });

  app.put('/api/config/providers', { preHandler }, async (req) => {
    const body = z
      .object({
        providers: z.array(
          z.object({
            id: z.string().min(1),
            base_url: z.string().url(),
            default_model: z.string().min(1),
            enabled: z.boolean().default(true),
            limits: z.object({
              rpm: z.number().int().positive(),
              timeoutSec: z.number().int().positive(),
              // 单价是选填：不填就是 0（算不出钱，预算闸不生效），不编假价
              inputUsdPerMillion: z.number().nonnegative().default(0),
              outputUsdPerMillion: z.number().nonnegative().default(0),
            }),
            api_key: z.string().optional(),
          }),
        ),
      })
      .parse(req.body);

    const existing = deps.config.getProvidersRaw();
    const providers = body.providers.map((input) => {
      const old = existing.find((provider) => provider.id === input.id);
      // 不回显明文 key：面板留空 = 沿用旧密文，填了才重新加密
      const apiKeyEnc = input.api_key ? deps.config.encrypt(input.api_key) : old?.api_key_enc;
      if (!apiKeyEnc) throw new Error(`provider ${input.id} 缺少 api_key`);
      return {
        id: input.id,
        base_url: input.base_url,
        default_model: input.default_model,
        enabled: input.enabled,
        limits: input.limits,
        api_key_enc: apiKeyEnc,
      };
    });
    await deps.config.saveProviders(providers);
    await deps.reload.reloadConfig();
    return { ok: true };
  });

  app.put('/api/config/sources', { preHandler }, async (req) => {
    const body = z.object({ sources: z.array(z.any()) }).parse(req.body);
    await deps.config.saveSources(body.sources as never);
    await deps.reload.reloadConfig();
    return { ok: true };
  });

  app.put('/api/config/channels', { preHandler }, async (req) => {
    const body = z.object({ channels: z.array(z.any()) }).parse(req.body);
    await deps.config.saveChannels(body.channels as never);
    await deps.reload.reloadConfig();
    return { ok: true };
  });

  app.put('/api/config/site', { preHandler }, async (req) => {
    await deps.config.saveSite(req.body);
    await deps.reload.reloadConfig();
    return { ok: true };
  });

  /** 「测一下这个 provider 通不通」：真发一次 8 token 的最小请求，比 ping 域名有意义。 */
  app.post('/api/config/test/provider', { preHandler }, async (req) => {
    const body = z.object({ providerId: z.string().min(1) }).parse(req.body);
    const provider = deps.config.resolveProvider(body.providerId);
    const response = await fetch(`${provider.base_url.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${provider.apiKey}` },
      body: JSON.stringify({
        model: provider.default_model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 8,
      }),
      signal: AbortSignal.timeout(15000),
    });
    return { ok: response.ok, status: response.status };
  });

  /** 「测一下这个源能不能解析」：只看状态码会骗人，要真解析出条目数。 */
  app.post('/api/config/test/source', { preHandler }, async (req) => {
    const body = z.object({ url: z.string().url() }).parse(req.body);
    const response = await fetch(body.url, { signal: AbortSignal.timeout(15000) });
    const text = await response.text();
    return { ok: response.ok, status: response.status, items: parseFeed(text).length };
  });
}
