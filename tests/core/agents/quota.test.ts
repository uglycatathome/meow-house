import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentRunner } from '../../../packages/core/src/agents/runner.ts';
import { RunQuota, QuotaExceededError, quotaLimitsOf } from '../../../packages/core/src/agents/quota.ts';
import { AgentStateStore } from '../../../packages/core/src/agents/state.ts';
import type { ActionHandler } from '../../../packages/core/src/agents/runner.ts';
import type { AgentMetaV3, ResolvedAction } from '../../../packages/core/src/agents/types.ts';
import { CapabilitySet } from '../../../packages/core/src/permissions/capabilities.ts';
import { makeTempRoot } from '../helpers.ts';

/**
 * P3 的第三道验收：**四类配额各有确定行为**。
 *
 * 「超限只挂当前步骤」是核心不变量：一步超了不该把整班的记录抹掉，
 * 也不该让后面的步骤接着跑（那样 `onError: stop` 就形同虚设）。
 */

const limits = (patch: Partial<AgentMetaV3['limits']> = {}): AgentMetaV3['limits'] => ({
  timeoutSec: 30,
  retries: 0,
  maxConcurrent: 1,
  misfire: 'skip',
  ...patch,
});

describe('RunQuota 单条判定', () => {
  it('token 预算按整次运行累加，到上限就拒', () => {
    const quota = new RunQuota({
      limits: { timeoutSec: 30, maxTokens: 100, maxOutputBytes: 0, maxMemoryBytes: 0 },
      deadlineAt: Date.now() + 30_000,
    });
    expect(() => quota.assertTokens({ prompt: 60, completion: 39 })).not.toThrow();
    expect(() => quota.assertTokens({ prompt: 60, completion: 40 })).toThrow(QuotaExceededError);
  });

  it('token 配额 0 表示不限（不悄悄给人一个上限）', () => {
    const quota = new RunQuota({
      limits: { timeoutSec: 30, maxTokens: 0, maxOutputBytes: 0, maxMemoryBytes: 0 },
      deadlineAt: Date.now() + 30_000,
    });
    expect(() => quota.assertTokens({ prompt: 10_000_000, completion: 10_000_000 })).not.toThrow();
  });

  it('输出按字节算，不是字符数', () => {
    const quota = new RunQuota({
      limits: { timeoutSec: 30, maxTokens: 0, maxOutputBytes: 10, maxMemoryBytes: 0 },
      deadlineAt: Date.now() + 30_000,
    });
    expect(() => quota.assertOutput(10)).not.toThrow();
    expect(() => quota.assertOutput(11)).toThrow(/outputBytes/);
    // 一个汉字 3 字节：`你好世界` 是 12 字节，按字符数会漏判
    expect(() => quota.assertOutput(Buffer.byteLength('你好世界', 'utf8'))).toThrow();
  });

  it('超时的报错文案保留「超时」，运维靠它搜日志', () => {
    const quota = new RunQuota({
      limits: { timeoutSec: 1, maxTokens: 0, maxOutputBytes: 0, maxMemoryBytes: 0 },
      deadlineAt: Date.now() - 5_000,
    });
    expect(quota.timeoutError().message).toContain('超时');
    expect(quota.timeoutError().message).toContain('配额超限（timeout）');
    expect(quota.remainingMs()).toBe(0);
  });

  it('缺省值来自 agent.md：输出 8MB，token 与内存不限', () => {
    const parsed = quotaLimitsOf(limits());
    expect(parsed).toEqual({ timeoutSec: 30, maxTokens: 0, maxOutputBytes: 8 * 1024 * 1024, maxMemoryBytes: 0 });
  });
});

async function forge(limitPatch: Partial<AgentMetaV3['limits']>, handlers: Record<string, ActionHandler>) {
  const paths = await makeTempRoot('meow-quota-');
  const state = new AgentStateStore();
  const runner = new AgentRunner({
    paths,
    state,
    executor: { resolve: (action) => handlers[action.id] ?? null },
  });
  const agent: AgentMetaV3 = {
    schema: 3,
    id: 'quota-cat',
    cat: { name: '配额的猫', role: '测试员', breed: '短毛', palette: { coat: '#000', accent: '#fff' } },
    triggers: [{ manual: true }],
    limits: limits(limitPatch),
    ai: { provider: 'fake', model: 'fake', temperature: 0 },
    io: { read: [], write: [] },
    actions: [],
  };
  const action = (id: string, onError: 'stop' | 'continue'): ResolvedAction => ({
    index: 0,
    id,
    name: id,
    room: 'living-room',
    params: {},
    io: { read: [], write: [] },
    capabilities: CapabilitySet.unrestricted(),
    ai: { provider: 'fake', model: 'fake', temperature: 0 },
    onError,
    scriptPath: null,
    promptPath: null,
  });
  return { runner, agent, action, paths };
}

describe('配额超限只挂当前步骤', () => {
  it('输出超字节上限：该步判失败，onError=continue 时下一步照跑', async () => {
    const { runner, agent, action } = await forge({ maxOutputBytes: 16 }, {
      big: () => ({ text: 'x'.repeat(100) }),
      after: () => ({ ok: true }),
    });

    const result = await runner.run(agent, [action('big', 'continue'), action('after', 'continue')], 'manual');

    expect(result.status).toBe('partial');
    expect(result.actions[0]).toMatchObject({ status: 'failed' });
    expect(result.actions[0]?.error).toMatch(/配额超限（outputBytes）/);
    expect(result.actions[1]?.status).toBe('success');
  });

  it('输出超限 + onError=stop：后面那步不跑，记录里也没它的执行痕迹', async () => {
    const { runner, agent, action } = await forge({ maxOutputBytes: 16 }, {
      big: () => ({ text: 'x'.repeat(100) }),
      after: () => ({ ok: true }),
    });

    const result = await runner.run(agent, [action('big', 'stop'), action('after', 'continue')], 'manual');

    expect(result.status).toBe('failed');
    expect(result.actions[1]?.status).toBe('pending');
    expect(result.actions[1]?.startedAt).toBeUndefined();
  });

  it('内存超上限：第一步就不起跑（粗粒度熔断，量的是整个进程）', async () => {
    const { runner, agent, action } = await forge({ maxMemoryBytes: 1024 }, {
      first: () => ({ ok: true }),
    });

    const result = await runner.run(agent, [action('first', 'stop')], 'manual');

    expect(result.status).toBe('failed');
    expect(result.actions[0]?.error).toMatch(/配额超限（memory）/);
    // 记录里要说明白它量的是什么，否则运维会以为这只猫真吃了 1KB
    expect(result.actions[0]?.error).toMatch(/整个内核/);
  });

  it('配额没配就一步不拦：默认行为与 P3 之前一致', async () => {
    const { runner, agent, action } = await forge({}, { first: () => ({ text: 'y'.repeat(100) }) });
    const result = await runner.run(agent, [action('first', 'stop')], 'manual');
    expect(result.status).toBe('success');
  });
});
