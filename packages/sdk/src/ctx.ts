import { parseJsonLoose } from './json.js';
import { currentBinding, type HostCallOptions, type RunBinding } from './run.js';

/**
 * 动作脚本用的上下文，形状与老仓 `mimi-house/sdk` 的 `ctx` **逐项对齐**。
 *
 * 差别只在实现：老仓每个动作是子进程，`ctx` 是 HTTP 客户端（`MIMI_API` + `MIMI_TOKEN`）；
 * 这里所有调用都走「运行绑定」里的 `call`。P4 之后动作又跑在子进程里，但那条 `call`
 * 接的是 **IPC**：子进程说「我要调 /data」，宿主贴上一次性的票、用 `app.inject()`
 * 走真内部路由。所以 `ctx` 面与老仓逐项一致，传输层换了两轮，动作代码一行没改。
 *
 * 刻意保留的怪癖（都是老仓踩出来的，改了就变行为）：
 * - `ctx.input` 是**上一步的输出**，不同步变化；
 * - `ctx.writeData` 的 `zone` 只有 `inbox` / `channels`；
 * - `outbox.get()` 对「不存在」返回 `null` 而不是抛错。
 */

function binding(): RunBinding {
  const current = currentBinding();
  if (!current) {
    throw new Error(
      'ctx 只能在运行器里使用：当前没有运行绑定（直接把动作脚本当普通模块调用会出现这个错）',
    );
  }
  return current;
}

async function host<T>(path: string, options?: HostCallOptions): Promise<T> {
  const current = binding();
  return (await current.call(current.token, path, options)) as T;
}

export interface SdkSource {
  id: string;
  type: string;
  url?: string;
  tags: string[];
  list_url?: string;
  link_pattern?: string;
  title_include?: string[];
  items_path?: string;
  title_field?: string;
  url_field?: string;
  time_field?: string;
  org_field?: string;
  headers?: Record<string, string>;
  max_age_days?: number;
  max_items?: number;
}

export interface SdkRecord {
  id: string;
  zone: string;
  channel: string;
  created_at: string;
  tags: string[];
  body: string;
  source_url?: string | null;
  [key: string]: unknown;
}

export const ctx = {
  get agentId(): string {
    return currentBinding()?.agentId ?? '';
  },

  get runId(): string {
    return currentBinding()?.runId ?? '';
  },

  get trigger(): string {
    return currentBinding()?.trigger ?? 'cron';
  },

  get chain(): string[] {
    return currentBinding()?.chain ?? [];
  },

  get depth(): number {
    return currentBinding()?.depth ?? 0;
  },

  get authorizedTargets(): string[] {
    return currentBinding()?.authorizedTargets ?? [];
  },

  agents: {
    async list(): Promise<Array<Record<string, unknown>>> {
      const result = await host<{ agents: Array<Record<string, unknown>> }>('/agents');
      return result.agents;
    },
    async inspect(id: string): Promise<Record<string, unknown>> {
      return host(`/agents/${encodeURIComponent(id)}/source`);
    },
    async fix(
      id: string,
      input: { reason: string; files: Array<{ path: string; content: string }> },
    ): Promise<Record<string, unknown>> {
      return host(`/agents/${encodeURIComponent(id)}/fix`, { method: 'POST', body: input });
    },
    async proposeChange(input: {
      target: string;
      reason: string;
      files: Array<{ path: string; content: string }>;
    }): Promise<Record<string, unknown>> {
      return host('/changes', { method: 'POST', body: input });
    },
    async listChanges(): Promise<Array<Record<string, unknown>>> {
      const result = await host<{ changes: Array<Record<string, unknown>> }>('/changes');
      return result.changes;
    },
  },

  actions: {
    async list(): Promise<Array<Record<string, unknown>>> {
      const result = await host<{ actions: Array<Record<string, unknown>> }>('/actions');
      return result.actions;
    },
    async source(id: string): Promise<Record<string, unknown>> {
      return host(`/actions/${encodeURIComponent(id)}/source`);
    },
    async proposeChange(
      id: string,
      input: { reason: string; files: Array<{ path: string; content: string }> },
    ): Promise<Record<string, unknown>> {
      return host('/changes', {
        method: 'POST',
        body: { ...input, scope: 'shared', actionId: id },
      });
    },
  },

  logs: {
    async query(
      query: {
        since?: string;
        until?: string;
        type?: string;
        agent?: string;
        level?: 'info' | 'warn' | 'error';
        limit?: number;
      } = {},
    ): Promise<Array<Record<string, unknown>>> {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) params.set(key, String(value));
      }
      const suffix = params.toString();
      const result = await host<{ logs: Array<Record<string, unknown>> }>(
        `/logs${suffix ? `?${suffix}` : ''}`,
      );
      return result.logs;
    },
    async summary(date?: string): Promise<string> {
      const suffix = date ? `?date=${encodeURIComponent(date)}` : '';
      const result = await host<{ summary: string }>(`/logs/summary${suffix}`);
      return result.summary;
    },
  },

  get action() {
    const action = currentBinding()?.action ?? null;
    if (!action) return null;
    return {
      id: action.id,
      name: action.name,
      index: action.index,
      room: action.room,
      params: action.params,
    };
  },

  get params(): Record<string, unknown> {
    return currentBinding()?.action?.params ?? {};
  },

  get input(): unknown {
    return currentBinding()?.input;
  },

  async log(message: string): Promise<void> {
    await host('/log', { method: 'POST', body: { message: String(message ?? '') } });
  },

  async setState(state: 'thinking' | 'working' | 'transferring' | 'walking'): Promise<void> {
    await host('/state', { method: 'POST', body: { state } });
  },

  async readData(query: { channel: string; zone?: string; limit?: number }): Promise<SdkRecord[]> {
    const params = new URLSearchParams({
      channel: query.channel,
      zone: query.zone ?? 'channels',
      limit: String(query.limit ?? 50),
    });
    const result = await host<{ records: SdkRecord[] }>(`/data?${params.toString()}`);
    return result.records;
  },

  async writeData(input: {
    zone: 'inbox' | 'channels';
    channel: string;
    body: string;
    title?: string;
    tags?: string[];
    dedupe_key?: string;
    source_url?: string;
    extra?: Record<string, unknown>;
  }): Promise<SdkRecord> {
    const result = await host<{ record: SdkRecord }>('/data', { method: 'POST', body: input });
    return result.record;
  },

  async callAI(input: {
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
    temperature?: number;
    maxTokens?: number;
    model?: string;
  }): Promise<{ content: string; usage: { prompt: number; completion: number } }> {
    return host('/ai', {
      method: 'POST',
      body: {
        messages: input.messages,
        temperature: input.temperature,
        maxTokens: input.maxTokens,
        model: input.model,
      },
    });
  },

  async prompt(): Promise<string> {
    const result = await host<{ content: string }>('/prompt');
    return result.content;
  },

  /**
   * 读一把房主登记的密钥（清单里要有 `secret:<名字>`）。
   *
   * 拿到的是明文，用完就扔——**别写进日志、别写进 data、别塞进返回值**：
   * 返回值会进运行记录，而密钥落进记录之后就再也说不清它流到哪了。
   *
   * 三种失败分得很清楚：
   * - 403：清单里没声明这个名字（这是你该改插件的地方）；
   * - 404：房主还没登记这个名字（这是要去找房主的地方）；
   * - 其余：房主的配置解不开（钥匙换了），也不是你的错。
   */
  async secret(name: string): Promise<string> {
    const result = await host<{ secret: string }>(`/secret/${encodeURIComponent(name)}`);
    return result.secret;
  },

  async getSources(query: { channel?: string; ids?: string[] }): Promise<SdkSource[]> {
    const params = new URLSearchParams();
    if (query.channel) params.set('channel', query.channel);
    if (query.ids) params.set('ids', query.ids.join(','));
    const result = await host<{ sources: SdkSource[] }>(`/sources?${params.toString()}`);
    return result.sources;
  },

  memory: {
    async read(): Promise<string> {
      const result = await host<{ content: string }>('/memory');
      return result.content;
    },
    async write(content: string): Promise<void> {
      await host('/memory', { method: 'PUT', body: { content } });
    },
  },

  async subscriptions(): Promise<Array<Record<string, unknown>>> {
    const result = await host<{ subscriptions: Array<Record<string, unknown>> }>('/subscriptions');
    return result.subscriptions;
  },

  /** 某订阅者近期已成功发送的日报（跨天去重用）。 */
  async sentDigests(
    username: string,
    opts?: { days?: number; limit?: number },
  ): Promise<Array<{ id: string; at: string; itemCount: number; markdown: string }>> {
    const params = new URLSearchParams({
      username,
      days: String(opts?.days ?? 7),
      limit: String(opts?.limit ?? 10),
    });
    const result = await host<{
      digests: Array<{ id: string; at: string; itemCount: number; markdown: string }>;
    }>(`/sent?${params.toString()}`);
    return result.digests;
  },

  outbox: {
    async enqueue(batch: Record<string, unknown>): Promise<{ created: boolean }> {
      return host('/outbox', { method: 'POST', body: batch });
    },
    /** 同一封还在排队时用新内容覆盖；已发出的不动（周报要发最新那一版）。 */
    async enqueueOrReplace(
      batch: Record<string, unknown>,
    ): Promise<{ created: boolean; replaced?: boolean }> {
      return host('/outbox', { method: 'POST', body: { ...batch, replace: true } });
    },
    async pending(opts?: { dueOnly?: boolean }): Promise<Array<Record<string, unknown>>> {
      const query = opts?.dueOnly === false ? '?due=0' : '';
      const result = await host<{ batches: Array<Record<string, unknown>> }>(`/outbox${query}`);
      return result.batches;
    },
    /** 读一封邮件（排队中或已发出都算）；不存在返回 null。 */
    async get(id: string): Promise<{
      id: string;
      username: string;
      status: string;
      itemCount: number;
      deliverAt: string;
      markdown: string;
    } | null> {
      try {
        const result = await host<{
          batch: {
            id: string;
            username: string;
            status: string;
            itemCount: number;
            deliverAt: string;
            markdown: string;
          };
        }>(`/outbox/${encodeURIComponent(id)}`);
        return result.batch;
      } catch (error) {
        // 404 就是没有这一封；别的错误照旧抛
        if (error instanceof Error && error.message.includes('404')) return null;
        throw error;
      }
    },
    async deliver(id: string): Promise<{ ok: boolean }> {
      return host(`/outbox/${id}/deliver`, { method: 'POST', body: {} });
    },
  },

  config: {
    /** 日报送达时刻（Asia/Shanghai 的本地时:分）。 */
    async dailyDelivery(): Promise<{ hour: number; minute: number }> {
      return host('/delivery/daily');
    },
    /** 周报送达时刻（0=周日…6=周六，hour 为上海时区整点）。 */
    async weeklyDelivery(): Promise<{ weekday: number; hour: number }> {
      return host('/delivery/weekly');
    },
  },
};

/**
 * 只声明了 prompt 的动作：把提示词当系统消息，输入当用户消息，抠 JSON 出来。
 *
 * 与老仓 `runActions` 里的分支一致，包括那句「只输出 JSON，不要解释，不要代码块」——
 * 提示词文件本身不写这句，靠 SDK 拼。
 */
export async function runPromptAction(input: unknown): Promise<unknown> {
  const prompt = await ctx.prompt();
  const result = await ctx.callAI({
    messages: [
      { role: 'system', content: `${prompt}\n\n只输出 JSON，不要解释，不要代码块。` },
      { role: 'user', content: JSON.stringify(input ?? null) },
    ],
  });
  return parseJsonLoose(result.content);
}
