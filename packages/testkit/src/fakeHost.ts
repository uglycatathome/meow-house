import { createHostClient, type HostClient } from '@meow-house/sdk';

export interface FakeHostOptions {
  permissions: readonly string[];
  /** 预置数据：key → body */
  seed?: Record<string, string>;
  /** 假的模型回复，默认回显 prompt 长度 */
  aiReply?: (prompt: string) => string;
}

export interface FakeHost {
  client: HostClient;
  /** 测试断言用：所有写过的 key 与内容 */
  writes: Array<{ key: string; body: string }>;
  logs: Array<{ level: string; message: string }>;
  /** 每个被拒绝的调用，用于验证「声明什么权限就只能做什么」 */
  denials: Array<{ kind: string; target: string }>;
}

/**
 * 假宿主：把内核的权限校验前移到内存里，插件作者不启内核也能跑测试。
 * 关键性质 —— **声明什么权限就只能做什么**，多一点也不行。
 */
export function createFakeHost(options: FakeHostOptions): FakeHost {
  const store = new Map<string, string>(Object.entries(options.seed ?? {}));
  const writes: FakeHost['writes'] = [];
  const logs: FakeHost['logs'] = [];
  const denials: FakeHost['denials'] = [];

  const baseUrl = 'https://fake.meow.invalid';
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';

    const json = (status: number, payload: unknown): Response =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    if (url.pathname.startsWith('/api/internal/data/')) {
      const key = decodeURIComponent(url.pathname.slice('/api/internal/data/'.length));
      if (method === 'GET') {
        if (!store.has(key)) return json(404, { error: 'not found' });
        return json(200, { body: store.get(key) ?? null });
      }
      if (method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { body?: string };
        const text = body.body ?? '';
        store.set(key, text);
        writes.push({ key, body: text });
        return json(200, { ok: true });
      }
      return json(405, { error: 'method not allowed' });
    }

    if (url.pathname === '/api/internal/ai') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { prompt?: string };
      const prompt = body.prompt ?? '';
      const text = options.aiReply ? options.aiReply(prompt) : `echo:${prompt.length}`;
      return json(200, { text, model: 'fake-1', tokens: { in: prompt.length, out: text.length } });
    }

    if (url.pathname === '/api/internal/log') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { level?: string; message?: string };
      logs.push({ level: body.level ?? 'info', message: body.message ?? '' });
      return json(200, { ok: true });
    }

    return json(404, { error: 'not found' });
  }) as typeof fetch;

  const client = createHostClient(options.permissions, {
    baseUrl,
    token: 'fake-token',
    fetchImpl,
  });

  return { client, writes, logs, denials };
}
