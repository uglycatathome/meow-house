import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RunQuota } from '../../../packages/core/src/agents/quota.ts';
import { actionContextOf, type RunContext } from '../../../packages/core/src/agents/runContext.ts';
import type { ResolvedAction } from '../../../packages/core/src/agents/types.ts';
import { createHouse, type House } from '../../../packages/core/src/house.ts';
import { CapabilitySet } from '../../../packages/core/src/permissions/capabilities.ts';
import { makeTempRoot, seedFromExamples } from '../helpers.ts';

/**
 * P3 的路由级验收：**越权写入被拒并记 `internal.denied`；配额超限是 429 不是 403**。
 *
 * 这里不做「假服务」：走真 `createHouse` 的路由、真 `DataService` / `AiService` / `Outbox`，
 * 只把运行上下文直接塞进 `runCtx`（等于「这次运行已经登记好了」）。
 * 这样验的是装配后的实际链路，而不是某个函数单独的行为。
 */

const opened: House[] = [];

afterEach(async () => {
  for (const house of opened.splice(0)) {
    await house.scheduler.stop();
    await house.reload.close();
    await house.app.close();
  }
});

const narrowAction = (): ResolvedAction => ({
  index: 0,
  id: 'narrow',
  name: '只能碰 news-raw 的一步',
  room: 'news-house',
  params: {},
  io: { read: ['news-raw'], write: ['news-raw'] },
  capabilities: CapabilitySet.from({ io: { read: ['news-raw'], write: ['news-raw'] }, permissions: [] }),
  ai: { provider: 'example-openai-compatible', model: 'example-model', temperature: 0.3 },
  onError: 'stop',
  scriptPath: null,
  promptPath: null,
});

async function boot() {
  const paths = await makeTempRoot('meow-gate-route-');
  await seedFromExamples(paths);
  const agentsDir = path.join(paths.root, 'agents');
  const actionsDir = path.join(paths.root, 'actions');

  const house = await createHouse({
    paths,
    secret: 'test-master',
    agentsDir,
    actionsDir,
    logger: false,
  });
  opened.push(house);

  /** 登记一次「正在跑」的运行；返回它的票。 */
  const register = (token: string, opts: { usage?: { prompt: number; completion: number }; maxTokens?: number } = {}) => {
    const context: RunContext = {
      runId: 'run-1',
      agentId: 'narrow-cat',
      agentIo: { read: ['news-raw'], write: ['news-raw'] },
      agentCapabilities: CapabilitySet.forData({ read: ['news-raw'], write: ['news-raw'] }),
      quota: new RunQuota({
        limits: { timeoutSec: 30, maxTokens: opts.maxTokens ?? 0, maxOutputBytes: 0, maxMemoryBytes: 0 },
        deadlineAt: Date.now() + 30_000,
      }),
      ai: { provider: 'example-openai-compatible', model: 'example-model', temperature: 0.3 },
      actions: [actionContextOf(narrowAction())],
      currentIndex: 0,
      usage: opts.usage ?? { prompt: 0, completion: 0 },
      startedAt: new Date().toISOString(),
      chain: [],
      depth: 0,
      parentRunId: null,
      trigger: 'manual',
      input: null,
      authorizedTargets: [],
    };
    house.runCtx.register(token, context);
    return { authorization: `Bearer ${token}` };
  };

  return { house, register };
}

describe('越权走的是 403 + internal.denied', () => {
  it('写没权限的频道：403、记录没落盘、日志记一条越权', async () => {
    const { house, register } = await boot();
    const headers = register('token-narrow');

    const denied = await house.app.inject({
      method: 'POST',
      url: '/api/internal/data',
      headers,
      payload: { zone: 'channels', channel: 'news-invest', body: '越权的一条' },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error: 'forbidden' });

    // 真没写进去：不是「回了 403 但顺手也写了」。
    // 只断言目标频道：示例数据里本来就有 example-channel 的一条样例。
    expect(await house.data.list({ zone: 'channels', channel: 'news-invest' })).toEqual([]);

    await house.logStore.flush();
    const deniedLogs = await house.logStore.query({ type: 'internal.denied', limit: 10 });
    expect(deniedLogs).toHaveLength(1);
    expect(deniedLogs[0]?.data).toMatchObject({ url: '/api/internal/data', status: 403 });
    expect(String(deniedLogs[0]?.data.agent ?? deniedLogs[0]?.agent ?? '')).toContain('narrow');
  });

  it('读没权限的频道也是 403，不静默给空数组', async () => {
    const { house, register } = await boot();
    const headers = register('token-narrow-read');

    await house.app.inject({
      method: 'POST',
      url: '/api/internal/data',
      headers,
      payload: { zone: 'channels', channel: 'news-raw', body: '自己有权限的一条' },
    });

    const denied = await house.app.inject({
      method: 'GET',
      url: '/api/internal/data?zone=channels&channel=news-invest',
      headers,
    });
    expect(denied.statusCode).toBe(403);

    // 不指定频道 = 「我能看的都给我」：只回 news-raw
    const scoped = await house.app.inject({ method: 'GET', url: '/api/internal/data?zone=channels', headers });
    expect(scoped.statusCode).toBe(200);
    expect(scoped.json().records.map((record: { channel: string }) => record.channel)).toEqual(['news-raw']);
  });

  it('没有 ai:call / outbox:write 的插件，AI 与入队都被拒', async () => {
    const { house, register } = await boot();
    const headers = register('token-narrow-ai');

    const ai = await house.app.inject({
      method: 'POST',
      url: '/api/internal/ai',
      headers,
      payload: { messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(ai.statusCode).toBe(403);

    const outbox = await house.app.inject({
      method: 'POST',
      url: '/api/internal/outbox',
      headers,
      payload: {
        id: 'daily-1',
        username: 'owner',
        deliverer: 'email',
        target: 'owner@example.com',
        channels: ['news-raw'],
        itemCount: 1,
        markdown: '# 日报',
      },
    });
    expect(outbox.statusCode).toBe(403);
    expect(await house.outbox.pending({ dueOnly: false })).toEqual([]);
  });
});

describe('配额超限是 429，不算越权', () => {
  it('token 预算用尽：AI 调用被拒 429，日志记 rejected 而不是 denied', async () => {
    const { house, register } = await boot();
    const headers = register('token-quota', { usage: { prompt: 20, completion: 0 }, maxTokens: 10 });

    const response = await house.app.inject({
      method: 'POST',
      url: '/api/internal/ai',
      headers,
      payload: { messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(response.statusCode).toBe(429);
    expect(response.json().error).toMatch(/配额超限（tokens）/);

    await house.logStore.flush();
    expect(await house.logStore.query({ type: 'internal.denied', limit: 10 })).toEqual([]);
    expect((await house.logStore.query({ type: 'internal.rejected', limit: 10 })).length).toBeGreaterThan(0);
  });
});
