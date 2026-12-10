import { rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureBootstrapAdmin } from '../../../packages/core/src/auth/bootstrap.ts';
import { createHouse, type House } from '../../../packages/core/src/house.ts';
import { RunQuota } from '../../../packages/core/src/agents/quota.ts';
import { CapabilitySet } from '../../../packages/core/src/permissions/capabilities.ts';
import { makeTempRoot, seedFromExamples } from '../helpers.ts';
import { writeAction, writeAgent } from '../agents/builders.ts';

/**
 * 第 5 段的验收：**14 组路由全部挂上、SSE 有真实事件、装配能起来**。
 *
 * 这里走的是真 `createHouse`：真配置、真名册、真运行器、真路由。
 * 唯一的假件是「动作干什么」（一个空转函数），因为它属于第 6 段。
 */
const opened: House[] = [];

afterEach(async () => {
  for (const house of opened.splice(0)) {
    await house.scheduler.stop();
    await house.reload.close();
    await house.app.close();
  }
});

async function boot(opts: { withAdmin?: boolean } = {}) {
  const paths = await makeTempRoot('meow-house-');
  await seedFromExamples(paths);
  // 示例配置里的 users.md 是占位账号；删掉以便用「首次启动建 owner」这条真路径
  await rm(path.join(paths.config, 'users.md'), { force: true });

  const agentsDir = path.join(paths.root, 'agents');
  const actionsDir = path.join(paths.root, 'actions');
  await writeAction(actionsDir, 'noop', {
    md: {
      id: 'noop',
      name: '空转一步',
      room: 'living-room',
      params: ['params:', '  - { key: channel, label: 频道, type: channel, required: true }'].join('\n'),
      io: 'io: { read: ["{{channel}}"], write: ["{{channel}}"] }',
    },
  });
  await writeAgent(agentsDir, 'idle-cat', {
    name: '布偶',
    actions: ['  - { id: noop, mode: reference, params: { channel: example-channel } }'],
    io: '{ read: [example-channel], write: [example-channel] }',
    ai: '{ provider: example-openai-compatible, model: example-model, temperature: 0.3 }',
  });

  const house = await createHouse({
    paths,
    secret: 'test-master',
    agentsDir,
    actionsDir,
    logger: false,
    executor: {
      resolve: (action) =>
        action.id === 'noop'
          ? (hooks) => {
              hooks.log('空转完成');
              return undefined;
            }
          : null,
    },
  });
  opened.push(house);

  let password = '';
  if (opts.withAdmin !== false) {
    const result = await ensureBootstrapAdmin({ store: house.config, paths });
    password = result.password ?? '';
  }
  return { house, paths, password };
}

async function login(house: House, password: string) {
  const response = await house.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'owner', password },
  });
  expect(response.statusCode).toBe(200);
  const cookie = response.cookies[0];
  return `${cookie?.name}=${cookie?.value}`;
}

describe('createHouse 装配', () => {
  it('14 组路由都挂上，探活与名册公开可读', async () => {
    const { house } = await boot();
    const routes = house.app.printRoutes({ commonPrefix: false });

    for (const prefix of [
      'api/agents',
      'api/actions',
      'api/auth',
      'api/users',
      'api/config',
      'api/subscriptions',
      'api/data',
      'api/home',
      'api/invest',
      'api/admin/changes',
      'api/admin/logs',
      'api/stream',
      'api/internal',
      'api/health',
    ]) {
      expect(routes, `缺少路由 ${prefix}`).toContain(prefix);
    }

    const health = await house.app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({ ok: true, running: 0 });
  });

  it('没登录只能探活：其余接口 401；登录后按角色放行', async () => {
    const { house, password } = await boot();

    expect((await house.app.inject({ method: 'GET', url: '/api/agents' })).statusCode).toBe(401);

    const owner = await login(house, password);
    const agents = await house.app.inject({ method: 'GET', url: '/api/agents', headers: { cookie: owner } });
    expect(agents.statusCode).toBe(200);
    expect(agents.json().agents.map((agent: { id: string }) => agent.id)).toEqual(['idle-cat']);

    // 会员：能看成品频道，看不到管理面
    await house.config.saveUsers([
      ...house.config.getUsers(),
      {
        username: 'member1',
        display_name: '家人',
        role: 'member',
        password: '$scrypt$placeholder',
        status: 'active',
        created_at: new Date().toISOString(),
      },
    ]);
    const memberSession = await house.sessions.create({ username: 'member1', role: 'member' });
    const memberCookie = `mimi_sid=${memberSession.sid}`;

    expect((await house.app.inject({ method: 'GET', url: '/api/admin/logs', headers: { cookie: memberCookie } })).statusCode).toBe(403);
    expect((await house.app.inject({ method: 'GET', url: '/api/config/channels', headers: { cookie: memberCookie } })).statusCode).toBe(403);
    expect((await house.app.inject({ method: 'GET', url: '/api/data', headers: { cookie: memberCookie } })).statusCode).toBe(200);
    // 非成品区域的记录不给看
    expect(
      (await house.app.inject({ method: 'GET', url: '/api/data?zone=inbox', headers: { cookie: memberCookie } })).statusCode,
    ).toBe(403);
  });

  it('登录失败计数：错 5 次后 429，锁 1 分钟', async () => {
    const { house } = await boot();
    // 用不存在的用户名：锁是「IP + 用户名」为键的，别把真账号锁了让后面的用例登不进来
    for (let i = 0; i < 5; i += 1) {
      const response = await house.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'ghost', password: `wrong-${i}` },
      });
      expect(response.statusCode).toBe(401);
    }
    const locked = await house.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'ghost', password: 'wrong-again' },
    });
    expect(locked.statusCode).toBe(429);
    expect(locked.json()).toMatchObject({ error: 'too-many-attempts' });
  });
});

describe('/api/stream', () => {
  it('连上先收 snapshot，之后能收到 agent 事件', async () => {
    const { house, password } = await boot();
    const cookie = await login(house, password);

    await house.app.listen({ port: 0, host: '127.0.0.1' });
    const address = house.app.server.address();
    if (!address || typeof address === 'string') throw new Error('拿不到监听端口');

    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${address.port}/api/stream`, {
      headers: { cookie },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const readUntil = async (needle: string) => {
      const deadline = Date.now() + 3000;
      while (!buffer.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`等不到 ${needle}，已收到：${buffer.slice(0, 400)}`);
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
      return buffer;
    };

    // 第一帧必须是 snapshot：新页面不然要等下一班猫才有内容
    await readUntil('event: snapshot');
    expect(buffer).toContain('idle-cat');

    // 触发一次运行，等事件推过来
    await house.scheduler.enqueue('idle-cat', 'manual');
    await readUntil('event: agent.finished');
    expect(buffer).toContain('agent.running');

    controller.abort();
    await reader.cancel().catch(() => undefined);
  }, 20000);
});

describe('/api/internal', () => {
  it('没带 token 401；带过期 token 记 stale-token 且不算越权', async () => {
    const { house } = await boot();

    const missing = await house.app.inject({ method: 'GET', url: '/api/internal/context' });
    expect(missing.statusCode).toBe(401);
    expect(missing.json()).toMatchObject({ error: 'missing run token' });
    await house.logStore.flush();
    // 没带票算「调用方写错」，仍记 denied（老仓口径，健康日报据此看越权尝试）
    const deniedAfterMissing = await house.logStore.query({ type: 'internal.denied', limit: 10 });
    expect(deniedAfterMissing).toHaveLength(1);

    const stale = await house.app.inject({
      method: 'GET',
      url: '/api/internal/context',
      headers: { authorization: 'Bearer not-a-real-token' },
    });
    expect(stale.statusCode).toBe(401);
    await house.logStore.flush();
    // 带了票但票已失效：单独记 stale-token，**不再多算一次越权**
    expect((await house.logStore.query({ type: 'internal.stale-token', limit: 5 })).length).toBeGreaterThan(0);
    expect(await house.logStore.query({ type: 'internal.denied', limit: 10 })).toHaveLength(1);
  });

  it('真 token 能读到运行上下文，并按 io 写记录', async () => {
    const { house } = await boot();
    const token = 'test-run-token';
    house.runCtx.register(token, {
      runId: 'run-1',
      agentId: 'idle-cat',
      agentIo: { read: ['example-channel'], write: ['example-channel'] },
      agentCapabilities: CapabilitySet.forData({ read: ['example-channel'], write: ['example-channel'] }),
      quota: new RunQuota({ limits: { timeoutSec: 30, maxTokens: 0, maxOutputBytes: 8 * 1024 * 1024, maxMemoryBytes: 0 }, deadlineAt: Date.now() + 30_000 }),
      ai: { provider: 'example-openai-compatible', model: 'example-model', temperature: 0.3 },
      actions: [],
      currentIndex: null,
      usage: { prompt: 0, completion: 0 },
      startedAt: new Date().toISOString(),
      chain: ['news-editor'],
      depth: 1,
      parentRunId: 'parent-1',
      trigger: 'agent',
      input: { hello: true },
      authorizedTargets: [],
    });

    const headers = { authorization: `Bearer ${token}` };
    const context = await house.app.inject({ method: 'GET', url: '/api/internal/context', headers });
    expect(context.statusCode).toBe(200);
    expect(context.json()).toMatchObject({ trigger: 'agent', chain: ['news-editor'], depth: 1, parentRunId: 'parent-1' });

    const written = await house.app.inject({
      method: 'POST',
      url: '/api/internal/data',
      headers,
      payload: { zone: 'channels', channel: 'example-channel', body: '一条记录', title: '测试' },
    });
    expect(written.statusCode).toBe(200);
    expect(written.json().record).toMatchObject({ channel: 'example-channel', agent: 'idle-cat' });

    // 没授权的频道照旧 403
    const denied = await house.app.inject({
      method: 'POST',
      url: '/api/internal/data',
      headers,
      payload: { zone: 'channels', channel: 'other-channel', body: 'x' },
    });
    expect(denied.statusCode).toBe(403);
  });
});
