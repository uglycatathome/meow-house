import { watch, type FSWatcher } from 'chokidar';
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { readMd, writeMd } from '../lib/mdFile.js';
import type { HousePaths } from '../paths.js';
import { deliverersFileSchema, type Deliverer, type ResolvedDeliverer } from './deliverers.js';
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
}
