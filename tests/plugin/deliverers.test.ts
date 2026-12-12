import { createServer, type Server } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RunContextStore } from '../../packages/core/src/agents/runContext.ts';
import { DeliveryDeferredError } from '../../packages/core/src/delivery/outbox.ts';
import {
  PluginDeliveryRunner,
  type PluginDeliverer,
} from '../../packages/core/src/delivery/pluginDeliverer.ts';
import { createHouse, type House } from '../../packages/core/src/house.ts';
import type { DelivererEntry, DelivererRegistry } from '../../packages/core/src/plugins/deliverers.ts';
import { validateManifest } from '../../packages/sdk/src/manifest.ts';
import { cleanupTempDirs, makeTempRoot, seedFromExamples } from '../core/helpers.ts';

/**
 * deliverer 插件：清单契约、注册表、子进程执行、失败语义、配置与测试发送。
 *
 * 三件事最容易出事，这一组就盯着它们：
 * 1. **清单**：deliverer 必须 v2、必须有入口，且入口不能跑出插件目录；
 * 2. **失败语义**：`DeferredDeliveryError` 必须还原成投递层的 deferred
 *    （否则一次额度问题就烧掉三次重试，日报永久丢）；
 * 3. **权限**：没声明 `net:` 的投递器一个出口都没有，`secret:` 的读取走现成审计。
 */

const opened: House[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const house of opened.splice(0)) {
    // LogStore.append 是异步队列，app.close() 不等它；不 flush 会在 Windows 上删目录失败
    await house.logStore.flush();
    await house.app.close();
  }
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await cleanupTempDirs();
});

async function makeHouse(): Promise<House> {
  const paths = await makeTempRoot('meow-deliverer-');
  await seedFromExamples(paths);
  await mkdir(paths.plugins, { recursive: true });
  const house = await createHouse({ paths, secret: 'test-master', logger: false });
  opened.push(house);
  return house;
}

/** 一个只收不回的 HTTP 桩：拿到一次请求体就 resolve。 */
async function startSink(): Promise<{
  url: string;
  next: () => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}> {
  const queue: Array<Record<string, unknown>> = [];
  const waiters: Array<(value: Record<string, unknown>) => void> = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        body = { raw };
      }
      const waiter = waiters.shift();
      if (waiter) waiter(body);
      else queue.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  servers.push(server);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    next: () =>
      new Promise<Record<string, unknown>>((resolve) => {
        const queued = queue.shift();
        if (queued) resolve(queued);
        else waiters.push(resolve);
      }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function writeDelivererPlugin(
  root: string,
  id: string,
  options: {
    script: string;
    permissions?: string[];
    apiVersion?: number;
    entry?: string;
    requiresTarget?: boolean;
  },
): Promise<void> {
  const dir = path.join(root, id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'main.ts'), options.script, 'utf8');
  await writeFile(
    path.join(dir, 'plugin.json'),
    JSON.stringify(
      {
        id,
        kind: 'deliverer',
        apiVersion: options.apiVersion ?? 2,
        version: '0.1.0',
        name: `测试投递器 ${id}`,
        entry: options.entry ?? 'main.ts',
        permissions: options.permissions ?? [],
        ...(options.requiresTarget === undefined
          ? {}
          : { deliverer: { requiresTarget: options.requiresTarget } }),
      },
      null,
      2,
    ),
    'utf8',
  );
}

/** 一个把入参原样转发的投递器：桩服务器收到的就是内核交给插件的东西。 */
function echoScript(url: string, withSecret = false): string {
  return [
    'export default async function deliver(input, ctx) {',
    withSecret ? "  const key = await ctx.secret('push-key');" : '',
    `  const response = await fetch('${url}/push', {`,
    "    method: 'POST',",
    "    headers: { 'content-type': 'application/json' },",
    '    body: JSON.stringify({',
    '      title: input.title,',
    '      markdown: input.markdown,',
    '      target: input.target,',
    '      options: input.options,',
    withSecret ? '      secret: key,' : '',
    '    }),',
    '  });',
    '  if (!response.ok) throw new Error(`桩服务回了 ${response.status}`);',
    "  ctx.log('sent');",
    '}',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

describe('deliverer 清单规则', () => {
  const base = {
    id: 'echo-push',
    kind: 'deliverer',
    version: '0.1.0',
    name: '回声投递器',
    entry: 'main.ts',
    permissions: [],
  };

  it('v2 + entry 才通过，requiresTarget 可以写成 false', () => {
    expect(validateManifest({ ...base, apiVersion: 2 }).ok).toBe(true);
    expect(validateManifest({ ...base, apiVersion: 2, deliverer: { requiresTarget: false } }).ok).toBe(true);
  });

  it('v1 被拒：投递器协议随 v2 定稿', () => {
    const result = validateManifest({ ...base, apiVersion: 1 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((issue) => issue.field === 'apiVersion' && /deliverer 需要 apiVersion 2/.test(issue.message))).toBe(
        true,
      );
    }
  });

  it('缺 entry、或 entry 跑出插件目录，都拒', () => {
    const { entry: _entry, ...rest } = base;
    const missing = validateManifest({ ...rest, apiVersion: 2 });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.issues.some((issue) => issue.field === 'entry')).toBe(true);

    const escape = validateManifest({ ...base, apiVersion: 2, entry: '../escape.ts' });
    expect(escape.ok).toBe(false);
    if (!escape.ok) expect(escape.issues.some((issue) => issue.field === 'entry')).toBe(true);
  });

  it('非 deliverer 不许写 deliverer 字段；requiresTarget 必须是布尔', () => {
    const wrongKind = validateManifest({
      id: 'some-action',
      kind: 'action',
      apiVersion: 2,
      version: '0.1.0',
      name: '动作',
      permissions: [],
      deliverer: { requiresTarget: true },
    });
    expect(wrongKind.ok).toBe(false);
    if (!wrongKind.ok) expect(wrongKind.issues.some((issue) => issue.field === 'deliverer')).toBe(true);

    const badValue = validateManifest({ ...base, apiVersion: 2, deliverer: { requiresTarget: 'yes' } });
    expect(badValue.ok).toBe(false);
    if (!badValue.ok) {
      expect(badValue.issues.some((issue) => issue.field === 'deliverer.requiresTarget')).toBe(true);
    }
  });
});

describe('投递器注册表', () => {
  it('装上就出现在表里：入口解析成插件目录内的绝对路径，权限带得出来', async () => {
    const house = await makeHouse();
    await writeDelivererPlugin(house.paths.plugins, 'echo-push', {
      script: echoScript('http://127.0.0.1:1'),
      permissions: ['net:http://127.0.0.1:1', 'secret:push-key'],
    });
    await house.delivererPlugins.load();

    expect(house.delivererPlugins.errorList()).toEqual([]);
    const entry = house.delivererPlugins.get('echo-push');
    expect(entry?.entry).toBe('main.ts');
    expect(entry?.requiresTarget).toBe(true);
    expect(entry?.entryPath.startsWith(house.paths.plugins)).toBe(true);
    expect(entry?.capabilities.netScope()).toEqual(['http://127.0.0.1:1']);
    expect(entry?.permissions).toContain('secret:push-key');
  });

  it('入口缺失 / 越界：记错但不拖垮小屋，坏插件不进表', async () => {
    const house = await makeHouse();
    await writeDelivererPlugin(house.paths.plugins, 'missing-entry', {
      script: echoScript('http://127.0.0.1:1'),
      entry: 'dist/nope.ts',
    });
    await writeDelivererPlugin(house.paths.plugins, 'escape-entry', {
      script: echoScript('http://127.0.0.1:1'),
      entry: '../escape.ts',
    });
    await house.delivererPlugins.load();

    expect(house.delivererPlugins.list()).toEqual([]);
    const errors = house.delivererPlugins.errorList();
    expect(errors.find((item) => item.id === 'missing-entry')?.error).toContain('入口不存在');
    expect(errors.find((item) => item.id === 'escape-entry')?.error).toMatch(/点段|跑出/);
    // 内核照常可用：一个坏渠道插件不该让猫和动作一起停摆
    expect((await house.app.inject({ url: '/api/health' })).statusCode).toBe(200);
  });
});

describe('投递器运行时的失败语义', () => {
  const deliverer: PluginDeliverer = {
    id: 'echo',
    type: 'plugin',
    enabled: true,
    plugin: 'echo-push',
    options: {},
  };

  function fakeRegistry(entry: Partial<DelivererEntry> | null): DelivererRegistry {
    const full =
      entry === null
        ? undefined
        : ({
            id: 'echo-push',
            name: '回声',
            version: '0.1.0',
            dir: '.',
            entry: 'main.ts',
            entryPath: path.resolve('main.ts'),
            requiresTarget: true,
            capabilities: { netScope: () => [] },
            permissions: [],
            ...entry,
          } as unknown as DelivererEntry);
    const stub = { get: () => full, list: () => (full ? [full] : []) };
    return stub as unknown as DelivererRegistry;
  }

  it('DeferredDeliveryError 还原成 deferred；token 一定被摘掉', async () => {
    const runCtx = new RunContextStore();
    const runner = new PluginDeliveryRunner({
      registry: fakeRegistry({}),
      executor: {
        runDeliverer: async () => {
          const error = new Error('今日额度已用完');
          error.name = 'DeferredDeliveryError';
          throw error;
        },
      },
      runCtx,
    });

    await expect(
      runner.send(deliverer, 'who@example.com', { title: '标题', markdown: '正文' }),
    ).rejects.toBeInstanceOf(DeliveryDeferredError);
    expect(runCtx.size()).toBe(0);
  });

  it('插件没装、或需要 target 却是空的：给出能照着修的报错', async () => {
    const runCtx = new RunContextStore();
    const executor = { runDeliverer: async () => undefined };

    const missing = new PluginDeliveryRunner({
      registry: fakeRegistry(null),
      executor,
      runCtx,
    });
    await expect(
      missing.send(deliverer, 'who@example.com', { title: '标题', markdown: '正文' }),
    ).rejects.toThrow(/没有安装/);

    const emptyTarget = new PluginDeliveryRunner({
      registry: fakeRegistry({}),
      executor,
      runCtx,
    });
    await expect(emptyTarget.send(deliverer, '   ', { title: '标题', markdown: '正文' })).rejects.toThrow(
      /需要收件地址/,
    );
    expect(runCtx.size()).toBe(0);
  });
});

describe('投递器端到端', () => {
  async function adminCookie(house: House): Promise<string> {
    const { sid } = await house.sessions.create({ username: 'root', role: 'admin' });
    return `mimi_sid=${sid}`;
  }

  it('配置里的 plugin 渠道 → 子进程 → 桩服务；密钥走 ctx.secret，测试发送走真路由', async () => {
    const house = await makeHouse();
    const sink = await startSink();
    await house.config.saveNamedSecrets([{ name: 'push-key', note: '测试钥匙', value: 's3cret' }]);
    await writeDelivererPlugin(house.paths.plugins, 'echo-push', {
      script: echoScript(sink.url, true),
      permissions: [`net:${sink.url}`, 'secret:push-key'],
      requiresTarget: false,
    });
    await house.delivererPlugins.load();
    expect(house.delivererPlugins.errorList()).toEqual([]);

    await house.config.saveDeliverers([
      { id: 'echo', type: 'plugin', enabled: true, plugin: 'echo-push', options: { channel: 'ops' } },
    ]);

    const cookie = await adminCookie(house);
    // requiresTarget: false → 测试时地址可以留空
    const response = await house.app.inject({
      method: 'POST',
      url: '/api/config/test/deliverer',
      headers: { cookie },
      payload: { id: 'echo' },
    });
    expect(response.statusCode, response.body).toBe(200);

    const body = await sink.next();
    expect(body.title).toBe('meow-house 测试消息');
    expect(body.markdown).toContain('测试消息');
    expect(body.target).toBe('');
    expect(body.options).toEqual({ channel: 'ops' });
    expect(body.secret).toBe('s3cret');
    await sink.close();
  }, 60_000);

  it('没声明 net: 的投递器一个出口都没有', async () => {
    const house = await makeHouse();
    const sink = await startSink();
    await writeDelivererPlugin(house.paths.plugins, 'quiet-push', {
      script: echoScript(sink.url),
      permissions: [],
    });
    await house.delivererPlugins.load();
    await house.config.saveDeliverers([
      { id: 'quiet', type: 'plugin', enabled: true, plugin: 'quiet-push', options: {} },
    ]);

    await expect(
      house.pluginDeliverer!.send(house.config.resolveDeliverer('quiet') as PluginDeliverer, 'who@example.com', {
        title: '标题',
        markdown: '正文',
      }),
    ).rejects.toThrow(/net: 权限/);
    await sink.close();
  }, 60_000);

  it('GET 把已装投递器列给控制台；PUT 保存 plugin 渠道', async () => {
    const house = await makeHouse();
    await writeDelivererPlugin(house.paths.plugins, 'echo-push', {
      script: echoScript('http://127.0.0.1:1'),
      permissions: [`net:http://127.0.0.1:1`],
    });
    await house.delivererPlugins.load();
    const cookie = await adminCookie(house);

    const saved = await house.app.inject({
      method: 'PUT',
      url: '/api/config/deliverers',
      headers: { cookie },
      payload: {
        deliverers: [
          { id: 'echo', type: 'plugin', enabled: true, plugin: 'echo-push', options: { channel: 'ops' } },
        ],
      },
    });
    expect(saved.statusCode, saved.body).toBe(200);

    const listed = await house.app.inject({ url: '/api/config/deliverers', headers: { cookie } });
    expect(listed.statusCode).toBe(200);
    const payload = listed.json() as {
      deliverers: Array<{ id: string; type: string; plugin?: string; options?: Record<string, unknown> }>;
      plugins: Array<{ id: string; requiresTarget: boolean }>;
    };
    expect(payload.deliverers).toEqual([
      expect.objectContaining({ id: 'echo', type: 'plugin', plugin: 'echo-push', options: { channel: 'ops' } }),
    ]);
    expect(payload.plugins).toEqual([expect.objectContaining({ id: 'echo-push', requiresTarget: true })]);
  });
});

describe('订阅对「自带收件人」渠道放宽', () => {
  it('requiresTarget:false 可以留空；需要地址的仍被拦，选项里能看出要不要地址', async () => {
    const house = await makeHouse();
    const script = echoScript('http://127.0.0.1:1');
    await writeDelivererPlugin(house.paths.plugins, 'group-push', { script, requiresTarget: false });
    await writeDelivererPlugin(house.paths.plugins, 'mail-push', { script });
    await house.delivererPlugins.load();
    await house.config.saveDeliverers([
      { id: 'group', type: 'plugin', enabled: true, plugin: 'group-push', options: {} },
      { id: 'mail', type: 'plugin', enabled: true, plugin: 'mail-push', options: {} },
    ]);

    const channel = house.config.getChannels()[0]!.id;
    const { sid } = await house.sessions.create({ username: 'reader', role: 'member' });
    const cookie = `mimi_sid=${sid}`;
    const subscribe = (deliverer: string, target: string) =>
      house.app.inject({
        method: 'PUT',
        url: '/api/subscriptions/me',
        headers: { cookie },
        payload: { channels: [channel], profile: '', deliverer, target },
      });

    const allowed = await subscribe('group', '');
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(house.config.getSubscription('reader')?.target).toBe('');

    const rejected = await subscribe('mail', '');
    expect(rejected.statusCode).toBe(400);
    expect(rejected.body).toContain('需要收件地址');

    const options = await house.app.inject({ url: '/api/subscription-options', headers: { cookie } });
    const payload = options.json() as { deliverers: Array<{ id: string; requiresTarget: boolean }> };
    expect(payload.deliverers.find((item) => item.id === 'group')?.requiresTarget).toBe(false);
    expect(payload.deliverers.find((item) => item.id === 'mail')?.requiresTarget).toBe(true);
  });
});
