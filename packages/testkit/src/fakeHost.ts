import {
  PermissionSet,
  parsePermission,
  withRunBinding,
  currentBinding,
  type HostCallOptions,
  type RunActionInfo,
  type RunBinding,
  type SdkRecord,
} from '@meow-house/sdk';

/**
 * 假宿主：把内核的**内部接口**在内存里重放一遍，插件作者不启内核也能测动作。
 *
 * 它对齐的是 `packages/core/src/routes/internal.ts` 的那套路径与返回体，
 * 不是另造一套「测试专用 API」——后者会让「本地通过、装上就挂」变成常态。
 * 权限判定用 SDK 的 {@link PermissionSet}（与内核同一份解析口径），
 * 所以「声明什么就只能做什么」在测试里是真成立的，而不是靠注释提醒。
 *
 * 覆盖到的路径（与 SDK 的 `ctx` 一一对应）：
 * `/context` `/log` `/state` `/data` `/ai` `/prompt` `/secret/:name` `/sources`
 * `/memory` `/subscriptions` `/sent` `/outbox` `/outbox/:id` `/outbox/:id/deliver`
 * `/delivery/daily` `/delivery/weekly` `/logs/summary`。
 *
 * **没覆盖**的是协作类调用（`/agents`、`/changes`、`/actions` 源码、`/agents/:id/fix`）：
 * 它们要真的读插件目录、真要写文件，用假宿主测没有意义——那类动作请用真实
 * `createHouse()` + `app.inject()` 测（见 `docs/plugin-guide.md`）。
 */

export interface FakeHostOptions {
  /** 清单里声明的权限。**默认空**：不写就什么都做不了，和内核一致 */
  permissions?: readonly string[];
  /** 预置数据记录（`/data` 读得到） */
  records?: Array<Partial<SdkRecord> & { channel: string; body: string }>;
  /** 预置密钥：`ctx.secret(name)` 取到的明文（清单里要有 `secret:<name>`） */
  secrets?: Record<string, string>;
  /** 预置订阅者（`/subscriptions` 读得到） */
  subscriptions?: Array<Record<string, unknown>>;
  /** 预置源列表（`/sources` 读得到） */
  sources?: Array<Record<string, unknown>>;
  /** 预置待发邮件（`/outbox` 读得到） */
  batches?: Array<Partial<FakeBatch> & { id: string; username: string; markdown: string }>;
  /** 动作提示词（`ctx.prompt()` 读得到；真实内核会做 `{{参数}}` 渲染，这里原样返回） */
  prompt?: string;
  /** 预置记忆（按 agentId） */
  memories?: Record<string, string>;
  /** 假模型：拿到 messages 返回文本；默认回显最后一条用户消息的长度 */
  ai?: (messages: AiMessage[]) => string | { content: string; usage?: { prompt: number; completion: number } };
  dailyDelivery?: { hour: number; minute: number };
  weeklyDelivery?: { weekday: number; hour: number };
  /** 没在运行时里调用 `call` 时用的身份，默认 `test-agent` */
  agentId?: string;
  now?: () => Date;
}

export interface AiMessage {
  role: 'system' | 'user' | 'assistant' | string;
  content: string;
}

/** 与内核 outbox 的一封邮件同形（只保留假宿主会用到的字段）。 */
export interface FakeBatch {
  id: string;
  username: string;
  deliverer: string;
  target: string;
  channels: string[];
  itemCount: number;
  markdown: string;
  deliverAt: string;
  status: 'pending' | 'sent';
  createdAt: string;
}

export interface FakeRunOptions {
  agentId?: string;
  runId?: string;
  /** `ctx.input`：上一步的输出 */
  input?: unknown;
  trigger?: string;
  chain?: string[];
  depth?: number;
  parentRunId?: string | null;
  authorizedTargets?: string[];
  /** 当前动作信息；传 `null` 表示「没有动作」（例如投递器场景） */
  action?: Partial<RunActionInfo> | null;
}

export interface FakeHost {
  /** 与内核同一份权限解析结果，用来在断言里解释「为什么被拒」 */
  readonly permissions: PermissionSet;
  /**
   * 在运行绑定下执行插件代码——动作脚本的默认导出就这样跑：
   * `await host.run(() => action())`。绑定里装着权限、输入与假宿主本身。
   */
  run<T>(fn: () => T, options?: FakeRunOptions): T;
  /** 直接调一个内部接口（调试用；插件代码应通过 `ctx.*`） */
  call<T = unknown>(path: string, options?: HostCallOptions): Promise<T>;

  /** 写过的记录（按写入顺序） */
  writes: Array<{ id: string; zone: string; channel: string; body: string }>;
  /** `ctx.log` 与 `console.log` 的输出 */
  logs: Array<{ level: string; message: string }>;
  /** 每一次被权限拒绝的调用：`{ kind, target }` */
  denials: Array<{ kind: string; target: string }>;
  /** 成功读过的密钥名字（不含明文） */
  secretsRead: string[];
  /** 当前所有数据记录（新的在前） */
  records: SdkRecord[];
  /** 当前所有邮件批次 */
  batches: FakeBatch[];
  /** 发出去的批次 id 与时间 */
  deliveries: Array<{ id: string; deliveredAt: string }>;
  /** 记忆：agentId → 内容 */
  memories: Map<string, string>;
  /** 猫的姿势：agentId → state */
  states: Map<string, string>;
}

const BASE = 'https://fake.meow.invalid';

/** 与 SDK `PermissionSet` 内部同一套通配规则（`news-*` / `news-?-daily`）。 */
function matchesPattern(pattern: string, value: string): boolean {
  if (pattern === value) return true;
  if (!pattern.includes('*') && !pattern.includes('?')) return false;
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(value);
}

function httpError(path: string, status: number, payload: unknown): Error {
  return new Error(`${path.split('?')[0]} 失败：${status} ${JSON.stringify(payload)}`);
}

function parseBody<T>(options?: HostCallOptions): T {
  // 内核的 hostCall 走 IPC，body 已经是对象；直接调 call() 时允许给字符串
  const body = options?.body;
  if (typeof body === 'string') return JSON.parse(body) as T;
  return (body ?? {}) as T;
}

export function createFakeHost(options: FakeHostOptions = {}): FakeHost {
  const permissions = new PermissionSet(options.permissions ?? []);
  const agentDefault = options.agentId ?? 'test-agent';
  const now = options.now ?? (() => new Date());

  const records: SdkRecord[] = (options.records ?? []).map((item, index) => ({
    ...item,
    id: item.id ?? `seed-${index + 1}`,
    zone: item.zone ?? 'channels',
    channel: item.channel,
    created_at: item.created_at ?? now().toISOString(),
    tags: item.tags ?? [],
    body: item.body,
  }));
  const batches: FakeBatch[] = (options.batches ?? []).map((item) => ({
    id: item.id,
    username: item.username,
    deliverer: item.deliverer ?? 'webhook',
    target: item.target ?? 'test@example.com',
    channels: item.channels ?? [],
    itemCount: item.itemCount ?? 0,
    markdown: item.markdown,
    deliverAt: item.deliverAt ?? now().toISOString(),
    status: item.status ?? 'pending',
    createdAt: item.createdAt ?? now().toISOString(),
  }));

  const writes: FakeHost['writes'] = [];
  const logs: FakeHost['logs'] = [];
  const denials: FakeHost['denials'] = [];
  const secretsRead: string[] = [];
  const deliveries: FakeHost['deliveries'] = [];
  const memories = new Map<string, string>(Object.entries(options.memories ?? {}));
  const states = new Map<string, string>();
  const secrets = new Map<string, string>(Object.entries(options.secrets ?? {}));
  const sources = options.sources ?? [];
  const subscriptions = options.subscriptions ?? [];

  let recordSeq = records.length;
  let batchSeq = batches.length;

  const actorId = (): string => currentBinding()?.agentId ?? agentDefault;

  /** 权限拒绝：先记账再抛，错误文案与内核的 403 同形（含 capability）。 */
  const deny = (kind: string, target: string, capability: string): never => {
    denials.push({ kind, target });
    throw httpError(kind === 'secret' ? `/secret/${target}` : `/${kind.split(':')[0]}`, 403, {
      error: 'forbidden',
      capability,
      message: `没有 ${capability} 权限`,
    });
  };

  /** 能读哪些频道：把 `data:read:<模式>` 逐个与目标频道比对。 */
  const canRead = (channel: string): boolean =>
    (options.permissions ?? []).some((raw) => {
      const parsed = parsePermission(raw);
      return parsed?.type === 'data:read' && matchesPattern(parsed.pattern, channel);
    });

  const readScope = (): string[] =>
    (options.permissions ?? [])
      .map(parsePermission)
      .filter((item): item is NonNullable<typeof item> => item?.type === 'data:read')
      .map((item) => (item as { pattern: string }).pattern);

  const sortedRecords = (): SdkRecord[] =>
    [...records].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));

  const findBatch = (id: string): FakeBatch | undefined => batches.find((item) => item.id === id);

  async function call<T = unknown>(path: string, init?: HostCallOptions): Promise<T> {
    const url = new URL(path, BASE);
    const route = url.pathname;
    const method = init?.method ?? 'GET';
    const agent = actorId();

    // ---- 数据 -------------------------------------------------------------
    if (route === '/data') {
      if (method === 'POST') {
        const body = parseBody<{
          zone?: 'inbox' | 'channels';
          channel: string;
          body: string;
          title?: string;
          tags?: string[];
          dedupe_key?: string;
          source_url?: string;
        }>(init);
        if (!permissions.canWriteData(body.channel)) {
          deny('data:write', body.channel, `data:write:${body.channel}`);
        }
        if (body.dedupe_key) {
          const duplicate = records.find(
            (item) => item.channel === body.channel && item.dedupe_key === body.dedupe_key,
          );
          if (duplicate) throw httpError('/data', 409, { error: 'duplicate' });
        }
        recordSeq += 1;
        const record: SdkRecord = {
          id: `rec-${recordSeq}`,
          zone: body.zone ?? 'channels',
          channel: body.channel,
          created_at: now().toISOString(),
          tags: body.tags ?? [],
          body: body.body,
          ...(body.title ? { title: body.title } : {}),
          ...(body.source_url ? { source_url: body.source_url } : {}),
          ...(body.dedupe_key ? { dedupe_key: body.dedupe_key } : {}),
        };
        records.push(record);
        writes.push({ id: record.id, zone: record.zone, channel: record.channel, body: record.body });
        return { record } as T;
      }
      const channel = url.searchParams.get('channel') ?? '';
      if (!channel) throw httpError('/data', 400, { error: 'bad-request', message: '缺少 channel' });
      if (!permissions.canReadData(channel)) deny('data:read', channel, `data:read:${channel}`);
      const zone = url.searchParams.get('zone') ?? 'channels';
      const limit = Number(url.searchParams.get('limit') ?? 50) || 50;
      const result = sortedRecords()
        .filter((item) => item.zone === zone && item.channel === channel)
        .slice(0, limit);
      return { records: result } as T;
    }

    // ---- 模型 -------------------------------------------------------------
    if (route === '/ai') {
      if (!permissions.canCallAi()) deny('ai:call', 'ai', 'ai:call');
      const body = parseBody<{ messages?: AiMessage[] }>(init);
      const messages = body.messages ?? [];
      const reply = options.ai?.(messages);
      const content =
        typeof reply === 'string'
          ? reply
          : (reply?.content ??
            `echo:${messages.at(-1)?.content?.length ?? 0}`);
      const promptChars = messages.reduce((sum, item) => sum + item.content.length, 0);
      const usage = typeof reply === 'object' && reply?.usage
        ? reply.usage
        : { prompt: promptChars, completion: content.length };
      return { content, usage, model: 'fake-1' } as T;
    }

    if (route === '/prompt') return { content: options.prompt ?? '' } as T;

    // ---- 密钥 -------------------------------------------------------------
    if (route.startsWith('/secret/')) {
      const name = decodeURIComponent(route.slice('/secret/'.length));
      // 先判权限再查有没有这把钥匙：反过来就能把「屋里登记过哪些名字」试出来
      if (!permissions.canUseSecret(name)) deny('secret', name, `secret:${name}`);
      if (!secrets.has(name)) {
        throw httpError(`/secret/${name}`, 404, {
          error: 'secret-not-found',
          message: `房主还没有登记密钥 ${name}`,
        });
      }
      secretsRead.push(name);
      return { secret: secrets.get(name) } as T;
    }

    // ---- 源 / 记忆 / 订阅 --------------------------------------------------
    if (route === '/sources') {
      const channel = url.searchParams.get('channel');
      if (channel && !permissions.canReadData(channel)) {
        deny('data:read', channel, `data:read:${channel}`);
      }
      const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
      const scope = readScope();
      return {
        sources: sources.filter((source) => {
          const sourceChannel = String(source.channel ?? '');
          if (ids.length > 0) return ids.includes(String(source.id));
          if (channel) return sourceChannel === channel;
          return scope.some((pattern) => matchesPattern(pattern, sourceChannel));
        }),
      } as T;
    }

    if (route === '/memory') {
      if (method === 'PUT') {
        const body = parseBody<{ content?: string }>(init);
        memories.set(agent, body.content ?? '');
        return { ok: true } as T;
      }
      return { content: memories.get(agent) ?? '' } as T;
    }

    if (route === '/subscriptions') {
      // 一个频道都读不到 = 没配订阅相关权限，别把订阅者名单泄给它（与内核一致）
      return { subscriptions: readScope().length === 0 ? [] : subscriptions } as T;
    }

    // ---- 投递队列 -----------------------------------------------------------
    if (route === '/outbox') {
      if (method === 'POST') {
        if (!permissions.canOutbox('write')) deny('outbox', 'write', 'outbox:write');
        const body = parseBody<Record<string, unknown>>(init);
        const id = String(body.id ?? '');
        const replace = body.replace === true;
        const existing = findBatch(id);
        if (replace && existing && existing.status === 'pending') {
          existing.markdown = String(body.markdown ?? existing.markdown);
          existing.itemCount = Number(body.itemCount ?? existing.itemCount);
          existing.channels = Array.isArray(body.channels) ? (body.channels as string[]) : existing.channels;
          if (body.deliverAt) existing.deliverAt = String(body.deliverAt);
          return { created: false, replaced: true } as T;
        }
        if (existing) throw httpError('/outbox', 409, { error: 'duplicate' });
        batchSeq += 1;
        batches.push({
          id: id || `batch-${batchSeq}`,
          username: String(body.username ?? ''),
          deliverer: String(body.deliverer ?? ''),
          target: String(body.target ?? ''),
          channels: Array.isArray(body.channels) ? (body.channels as string[]) : [],
          itemCount: Number(body.itemCount ?? 0),
          markdown: String(body.markdown ?? ''),
          deliverAt: String(body.deliverAt ?? now().toISOString()),
          status: 'pending',
          createdAt: now().toISOString(),
        });
        return { created: true } as T;
      }
      if (!permissions.canOutbox('read')) deny('outbox', 'read', 'outbox:read');
      const dueOnly = url.searchParams.get('due') !== '0';
      const pending = batches.filter(
        (item) =>
          item.status === 'pending' && (!dueOnly || new Date(item.deliverAt).getTime() <= now().getTime()),
      );
      return { batches: pending } as T;
    }

    if (route.startsWith('/outbox/')) {
      const rest = route.slice('/outbox/'.length);
      const [id, verb] = rest.split('/');
      const batch = findBatch(decodeURIComponent(id ?? ''));
      if (verb === 'deliver' && method === 'POST') {
        if (!permissions.canOutbox('deliver')) deny('outbox', 'deliver', 'outbox:deliver');
        if (!batch) throw httpError(`/outbox/${id}/deliver`, 404, { error: 'not-found' });
        batch.status = 'sent';
        deliveries.push({ id: batch.id, deliveredAt: now().toISOString() });
        return { ok: true } as T;
      }
      if (!permissions.canOutbox('read')) deny('outbox', 'read', 'outbox:read');
      if (!batch) throw httpError(`/outbox/${id}`, 404, { error: 'not-found' });
      return { batch } as T;
    }

    if (route === '/sent') {
      // 与内核一致：只有主编猫能读「近期已发送」做跨天去重
      if (agent !== 'digest-editor') {
        throw httpError('/sent', 403, { error: 'forbidden' });
      }
      const username = url.searchParams.get('username') ?? '';
      const limit = Number(url.searchParams.get('limit') ?? 10) || 10;
      return {
        digests: batches
          .filter((item) => item.status === 'sent' && item.username === username)
          .slice(-limit)
          .reverse()
          .map((item) => ({
            id: item.id,
            at: item.deliverAt,
            itemCount: item.itemCount,
            markdown: item.markdown,
          })),
      } as T;
    }

    // ---- 运行上下文 / 杂项 --------------------------------------------------
    if (route === '/context') {
      const binding = currentBinding();
      return {
        trigger: binding?.trigger ?? 'cron',
        chain: binding?.chain ?? [],
        depth: binding?.depth ?? 0,
        parentRunId: binding?.parentRunId ?? null,
        input: binding?.input ?? null,
        authorizedTargets: binding?.authorizedTargets ?? [],
      } as T;
    }

    if (route === '/log') {
      const body = parseBody<{ message?: string; level?: string }>(init);
      logs.push({ level: body.level ?? 'info', message: String(body.message ?? '') });
      return { ok: true } as T;
    }

    if (route === '/state') {
      const body = parseBody<{ state?: string }>(init);
      states.set(agent, String(body.state ?? ''));
      return { ok: true } as T;
    }

    if (route === '/logs/summary') {
      const text = logs.map((item) => `[${item.level}] ${item.message}`).join('\n');
      return { summary: text || '（假宿主没有日志）' } as T;
    }

    if (route === '/delivery/daily') {
      return (options.dailyDelivery ?? { hour: 9, minute: 0 }) as T;
    }

    if (route === '/delivery/weekly') {
      return (options.weeklyDelivery ?? { weekday: 6, hour: 10 }) as T;
    }

    // ---- 协作类：假宿主故意不做 ---------------------------------------------
    if (
      route.startsWith('/agents') ||
      route.startsWith('/changes') ||
      route.startsWith('/actions') ||
      route.startsWith('/action/')
    ) {
      throw new Error(
        `假宿主没有实现 ${route}：协作类调用要真的读写插件目录，请用真实 createHouse() + app.inject() 测`,
      );
    }

    throw httpError(route, 404, { error: 'not-found' });
  }

  function run<T>(fn: () => T, runOptions: FakeRunOptions = {}): T {
    const action: RunActionInfo | null =
      runOptions.action === null
        ? null
        : {
            id: 'test-action',
            name: '测试动作',
            index: 0,
            room: 'test',
            params: {},
            io: { read: [], write: [] },
            ai: { provider: 'fake', model: 'fake-1', temperature: 0 },
            hasPrompt: false,
            ...runOptions.action,
          };
    const binding: RunBinding = {
      agentId: runOptions.agentId ?? agentDefault,
      runId: runOptions.runId ?? 'fake-run-1',
      token: 'fake-token',
      trigger: runOptions.trigger ?? 'cron',
      chain: runOptions.chain ?? [],
      depth: runOptions.depth ?? 0,
      parentRunId: runOptions.parentRunId ?? null,
      authorizedTargets: runOptions.authorizedTargets ?? [],
      action,
      input: runOptions.input ?? null,
      stdout: (line: string) => {
        logs.push({ level: 'stdout', message: line });
      },
      setState: async (state: string) => {
        states.set(binding.agentId, state);
      },
      call: (token: string, path: string, init?: HostCallOptions) => {
        void token;
        return call(path, init);
      },
    };
    return withRunBinding(binding, fn);
  }

  return {
    permissions,
    run,
    call,
    writes,
    logs,
    denials,
    secretsRead,
    records,
    batches,
    deliveries,
    memories,
    states,
  };
}
