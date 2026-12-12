import { watch, type FSWatcher } from 'chokidar';
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { readMd, writeMd } from '../lib/mdFile.js';
import type { HousePaths } from '../paths.js';
import { deliverersFileSchema, type Deliverer, type ResolvedDeliverer } from './deliverers.js';
import {
  namedSecretsFileSchema,
  SecretNotFoundError,
  type NamedSecret,
} from './namedSecrets.js';
import {
  channelsFileSchema,
  providersFileSchema,
  siteFileSchema,
  sourcesFileSchema,
  usersFileSchema,
  type ChannelConfig,
  type ProviderConfig,
  type SiteConfig,
  type SourceConfig,
  type UserConfig,
} from './schemas.js';
import { decryptSecret, encryptSecret, maskSecret } from './secrets.js';
import { subscriptionsFileSchema, type Subscription } from './subscriptions.js';

export interface ResolvedProvider extends ProviderConfig {
  apiKey: string;
}

/** 插件视角的一把命名密钥：只给名字、备注与掩码，密文与明文都不出门。 */
export interface NamedSecretView {
  name: string;
  note: string;
  masked: string;
  /** 密文解不开（主密钥变了 / 还是占位符）时为 false：面板据此提示「重新录一次」。 */
  configured: boolean;
}

/** 写密钥的入参：`value` 留空 = 沿用旧密文。 */
export interface NamedSecretInput {
  name: string;
  value?: string;
  note?: string;
}

export interface ConfigStoreOptions {
  /** 路径唯一来源，来自 resolveHousePaths()。 */
  paths: HousePaths;
  /** MEOW_SECRET 的值。只存在内存里，不落盘、不进日志。 */
  secret: string;
}

/**
 * 配置的内存视图 + 落盘入口。
 *
 * 约定：
 * - 文件不存在 = 该项未配置（返回空数组 / null）；文件存在但格式错**必须抛错**，
 *   不能悄悄当空处理 —— 配置写坏了却被当成「没配」，比启动失败更难查。
 * - 所有写操作先校验再写，写前快照到 `config/.history/`，可回滚。
 * - 所有 `*_enc` 只在这里解密，别处拿到的都是明文参数。
 */
export class ConfigStore {
  private readonly paths: HousePaths;
  private readonly secret: string;
  private site: SiteConfig | null = null;
  private users: UserConfig[] = [];
  private providers: ProviderConfig[] = [];
  private sources: SourceConfig[] = [];
  private channels: ChannelConfig[] = [];
  private subscriptions: Subscription[] = [];
  private deliverers: Deliverer[] = [];
  /** `config/secrets.md`：房主显式登记、供 `secret:<名字>` 读取的命名密钥。 */
  private namedSecrets: NamedSecret[] = [];
  private watcher: FSWatcher | null = null;

  constructor(opts: ConfigStoreOptions) {
    this.paths = opts.paths;
    this.secret = opts.secret;
  }

  private file(name: string): string {
    return path.join(this.paths.config, name);
  }

  /** 文件不存在视为未配置；文件存在但无法解析/校验时必须向上抛出。 */
  private async readOptional<T>(
    name: string,
    parse: (data: unknown) => T,
    fallback: T,
  ): Promise<T> {
    try {
      return parse((await readMd(this.file(name))).data);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return fallback;
      throw error;
    }
  }

  async loadAll(): Promise<void> {
    const channels = channelsFileSchema.parse((await readMd(this.file('channels.md'))).data).channels;
    const providers = providersFileSchema.parse((await readMd(this.file('providers.md'))).data).providers;
    const users = await this.readOptional(
      'users.md',
      (data) => usersFileSchema.parse(data).users,
      [],
    );
    const site = await this.readOptional<SiteConfig | null>(
      'site.md',
      (data) => siteFileSchema.parse(data),
      null,
    );
    const sources = await this.readOptional(
      'sources.md',
      (data) => sourcesFileSchema.parse(data).sources,
      [],
    );
    this.channels = channels;
    this.providers = providers;
    this.users = users;
    this.site = site;
    this.sources = sources;
    this.subscriptions = await this.readOptional(
      'subscriptions.md',
      (data) => subscriptionsFileSchema.parse(data).subscriptions,
      [],
    );
    this.deliverers = await this.readOptional(
      'deliverers.md',
      (data) => deliverersFileSchema.parse(data).deliverers,
      [],
    );
    this.namedSecrets = await this.readOptional(
      'secrets.md',
      (data) => namedSecretsFileSchema.parse(data).secrets,
      [],
    );
  }

  async saveUsers(users: UserConfig[]): Promise<void> {
    usersFileSchema.parse({ schema: 1, kind: 'users', users });
    this.users = users;
    await writeMd(this.file('users.md'), { schema: 1, kind: 'users', users });
  }

  async saveProviders(providers: ProviderConfig[]): Promise<void> {
    providersFileSchema.parse({ schema: 1, kind: 'providers', providers });
    await this.snapshot('providers');
    await writeMd(this.file('providers.md'), { schema: 1, kind: 'providers', providers });
    await this.loadAll();
  }

  async saveSources(sources: SourceConfig[]): Promise<void> {
    sourcesFileSchema.parse({ schema: 1, kind: 'sources', sources });
    await this.snapshot('sources');
    await writeMd(this.file('sources.md'), { schema: 1, kind: 'sources', sources });
    await this.loadAll();
  }

  async saveChannels(channels: ChannelConfig[]): Promise<void> {
    channelsFileSchema.parse({ schema: 1, kind: 'channels', channels });
    await this.snapshot('channels');
    await writeMd(this.file('channels.md'), { schema: 1, kind: 'channels', channels });
    await this.loadAll();
  }

  async saveSite(site: unknown): Promise<void> {
    const parsed = siteFileSchema.parse(site);
    await this.snapshot('site');
    await writeMd(this.file('site.md'), parsed as unknown as Record<string, unknown>);
    await this.loadAll();
  }

  /** 写前快照。返回快照文件名；原文件不存在时返回空串（首次创建没什么可备份的）。 */
  async snapshot(kind: string): Promise<string> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = path.join(this.paths.config, '.history', `${stamp}-${kind}.md`);
    await mkdir(path.dirname(target), { recursive: true });
    try {
      await copyFile(this.file(`${kind}.md`), target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return '';
      throw error;
    }
    return path.basename(target);
  }

  async history(kind: string): Promise<string[]> {
    try {
      const files = await readdir(path.join(this.paths.config, '.history'));
      return files.filter((f) => f.endsWith(`-${kind}.md`)).sort().reverse().slice(0, 20);
    } catch {
      return [];
    }
  }

  async restore(kind: string, file: string): Promise<void> {
    if (!/^[\w.-]+\.md$/.test(file) || !file.endsWith(`-${kind}.md`)) {
      throw new Error('非法的快照文件名');
    }
    await copyFile(path.join(this.paths.config, '.history', file), this.file(`${kind}.md`));
    await this.loadAll();
  }

  /** 配置文件变动回调。用于 runtime reload（P1 第 5 段接上）。 */
  watch(onChange: () => void): void {
    this.watcher = watch(this.paths.config, { ignoreInitial: true });
    this.watcher.on('all', () => onChange());
  }

  async close(): Promise<void> {
    await this.watcher?.close();
    this.watcher = null;
  }

  getSite(): SiteConfig {
    if (!this.site) throw new Error('配置尚未加载');
    return this.site;
  }

  /** 日报送达时刻；未显式配置时 siteFileSchema 已给默认值（每天 08:00）。 */
  getDailyDelivery(): { hour: number; minute: number } {
    return this.getSite().delivery.daily;
  }

  /** 周报送达时刻；未显式配置时 siteFileSchema 已给默认值（周六 10:00）。 */
  getWeeklyDelivery(): { weekday: number; hour: number } {
    return this.getSite().delivery.weekly;
  }

  getUsers(): UserConfig[] {
    return this.users;
  }

  /**
   * 列表用的 provider 视图：密文一律不返回，只给掩码。
   * 解密失败（占位符未替换 / MEOW_SECRET 变了）不算致命 —— 标 configured: false，
   * 让界面提示「去补 key」，而不是整个配置页 500。
   */
  listProviders(): Array<ProviderConfig & { api_key_enc: string; apiKeyMasked: string; configured: boolean }> {
    return this.providers.map((p) => {
      let apiKeyMasked = '***';
      let configured = true;
      try {
        apiKeyMasked = maskSecret(decryptSecret(p.api_key_enc, this.secret));
      } catch {
        configured = false;
      }
      return { ...p, api_key_enc: '***', apiKeyMasked, configured };
    });
  }

  getProvidersRaw(): ProviderConfig[] {
    return this.providers;
  }

  encrypt(plain: string): string {
    return encryptSecret(plain, this.secret);
  }

  resolveProvider(id: string): ResolvedProvider {
    const provider = this.providers.find((p) => p.id === id);
    if (!provider) throw new Error(`未找到 AI 服务商: ${id}`);
    if (!provider.enabled) throw new Error(`AI 服务商已禁用: ${id}`);
    return { ...provider, apiKey: decryptSecret(provider.api_key_enc, this.secret) };
  }

  getSources(channel?: string): SourceConfig[] {
    return this.sources.filter((s) => s.enabled && (!channel || s.channel === channel));
  }

  getSourcesRaw(): SourceConfig[] {
    return this.sources;
  }

  getChannels(): ChannelConfig[] {
    return this.channels;
  }

  getChannel(id: string): ChannelConfig | undefined {
    return this.channels.find((c) => c.id === id);
  }

  getSubscriptions(): Subscription[] {
    return this.subscriptions;
  }

  getSubscription(username: string): Subscription | undefined {
    return this.subscriptions.find((s) => s.username === username);
  }

  async saveSubscriptions(subscriptions: Subscription[]): Promise<void> {
    subscriptionsFileSchema.parse({ schema: 1, kind: 'subscriptions', subscriptions });
    await this.snapshot('subscriptions');
    await writeMd(this.file('subscriptions.md'), { schema: 1, kind: 'subscriptions', subscriptions });
    this.subscriptions = subscriptions;
  }

  getDeliverers(): Deliverer[] {
    return this.deliverers;
  }

  getDeliverer(id: string): Deliverer | undefined {
    return this.deliverers.find((d) => d.id === id);
  }

  /** 列表用的渠道视图：只暴露「够用」的元数据，密钥/URL 一律掩码。 */
  listDeliverers() {
    return this.deliverers.map((d) => {
      if (d.type === 'smtp') {
        return {
          id: d.id,
          type: d.type,
          enabled: d.enabled,
          configured: true,
          masked: `***@${d.options.user}`,
          options: {
            host: d.options.host,
            port: d.options.port,
            secure: d.options.secure,
            user: d.options.user,
            from: d.options.from ?? '',
          },
        };
      }
      if (d.type === 'serverchan') {
        return {
          id: d.id,
          type: d.type,
          enabled: d.enabled,
          configured: true,
          masked: '***',
          options: { baseUrl: d.options.baseUrl ?? '' },
        };
      }
      if (d.type === 'plugin') {
        // 插件渠道的 options 是非密钥配置，可以原样回给控制台；
        // 密钥不在这里——它在 config/secrets.md，插件自己用 ctx.secret 读
        return {
          id: d.id,
          type: d.type,
          enabled: d.enabled,
          configured: true,
          masked: '',
          plugin: d.plugin,
          options: { ...d.options },
        };
      }
      return {
        id: d.id,
        type: d.type,
        enabled: d.enabled,
        configured: true,
        masked: '***',
        options: { format: d.options.format },
      };
    });
  }

  resolveDeliverer(id: string): ResolvedDeliverer {
    const d = this.getDeliverer(id);
    if (!d) throw new Error(`未找到发送渠道: ${id}`);
    if (!d.enabled) throw new Error(`发送渠道已禁用: ${id}`);
    if (d.type === 'smtp') {
      return {
        id: d.id,
        type: d.type,
        enabled: true,
        options: {
          host: d.options.host,
          port: d.options.port,
          secure: d.options.secure,
          user: d.options.user,
          from: d.options.from,
          pass: decryptSecret(d.options.pass_enc, this.secret),
        },
      };
    }
    if (d.type === 'serverchan') {
      return {
        id: d.id,
        type: d.type,
        enabled: true,
        options: {
          sendkey: decryptSecret(d.options.sendkey_enc, this.secret),
          ...(d.options.baseUrl ? { baseUrl: d.options.baseUrl } : {}),
        },
      };
    }
    if (d.type === 'plugin') {
      return {
        id: d.id,
        type: d.type,
        enabled: true,
        plugin: d.plugin,
        options: { ...d.options },
      };
    }
    return {
      id: d.id,
      type: d.type,
      enabled: true,
      options: { url: decryptSecret(d.options.url_enc, this.secret), format: d.options.format },
    };
  }

  async saveDeliverers(deliverers: Deliverer[]): Promise<void> {
    deliverersFileSchema.parse({ schema: 1, kind: 'deliverers', deliverers });
    await this.snapshot('deliverers');
    await writeMd(this.file('deliverers.md'), { schema: 1, kind: 'deliverers', deliverers });
    this.deliverers = deliverers;
  }

  /* ------------------------------------------------------------------ *
   * 命名密钥（config/secrets.md）：只给 `secret:<名字>` 用
   * ------------------------------------------------------------------ */

  /**
   * 面板列表：名字 + 备注 + 掩码。
   *
   * 与 `listProviders()` 同一套口径——解不开**不算致命**：标 `configured: false`
   * 让界面提示「重新录一次」，而不是因为一把旧钥匙就让整页配置 500。
   */
  listNamedSecrets(): NamedSecretView[] {
    return this.namedSecrets.map((secret) => {
      let masked = '***';
      let configured = true;
      try {
        masked = maskSecret(decryptSecret(secret.value_enc, this.secret));
      } catch {
        configured = false;
      }
      return { name: secret.name, note: secret.note ?? '', masked, configured };
    });
  }

  /**
   * 插件读密钥的唯一出口（内部路由调它）。
   *
   * 找不到抛 {@link SecretNotFoundError}（房主没配），解不开抛解密错误（钥匙不对）——
   * 两种失败的含义不同，路由据此分别回 404 与配置错误，别混成一句「读不到」。
   */
  resolveNamedSecret(name: string): string {
    const secret = this.namedSecrets.find((item) => item.name === name);
    if (!secret) throw new SecretNotFoundError(name);
    return decryptSecret(secret.value_enc, this.secret);
  }

  /**
   * 整份覆盖写。**`value` 留空表示沿用旧密文**：面板不回显明文，
   * 只想改备注时不该被迫把钥匙再抄一遍（与 provider 的 `api_key` 同一条约定）。
   */
  async saveNamedSecrets(input: NamedSecretInput[]): Promise<void> {
    const existing = new Map(this.namedSecrets.map((secret) => [secret.name, secret.value_enc]));
    const secrets = input.map((item) => {
      const value = item.value?.trim() ? item.value : undefined;
      const valueEnc = value ? this.encrypt(value) : existing.get(item.name);
      if (!valueEnc) {
        throw new Error(`密钥 ${item.name} 还没有内容：新建时必须填一次明文`);
      }
      const note = item.note?.trim();
      return { name: item.name, value_enc: valueEnc, ...(note ? { note } : {}) };
    });

    // 先校验再写：重名、名字带冒号/wildcard 都在这道门里拦掉，别写进本子再让运行时挑一条
    const parsed = namedSecretsFileSchema.parse({ schema: 1, kind: 'secrets', secrets });
    await this.snapshot('secrets');
    await writeMd(this.file('secrets.md'), {
      schema: 1,
      kind: 'secrets',
      secrets: parsed.secrets,
    });
    this.namedSecrets = parsed.secrets;
  }
}
