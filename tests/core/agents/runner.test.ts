import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AgentRunner,
  clipOutput,
  MAX_OUTPUT,
  runsDir,
  summarizeFailure,
} from '../../../packages/core/src/agents/runner.ts';
import { AgentStateStore } from '../../../packages/core/src/agents/state.ts';
import type { ActionExecutor, ActionHandler, ActionRunHooks } from '../../../packages/core/src/agents/runner.ts';
import type { AgentMetaV3, ResolvedAction } from '../../../packages/core/src/agents/types.ts';
import { CapabilitySet } from '../../../packages/core/src/permissions/capabilities.ts';
import { EventBus } from '../../../packages/core/src/events/bus.ts';
import { readMd } from '../../../packages/core/src/lib/mdFile.ts';
import { EventLog } from '../../../packages/core/src/logs/logger.ts';
import { LogStore } from '../../../packages/core/src/logs/store.ts';
import type { HousePaths } from '../../../packages/core/src/paths.ts';
import { makeTempRoot } from '../helpers.ts';

function cat(limits: Partial<AgentMetaV3['limits']> = {}): AgentMetaV3 {
  return {
    schema: 3,
    id: 'demo',
    cat: { name: '测试猫', role: '测试员', breed: '短毛', palette: { coat: '#000', accent: '#fff' } },
    triggers: [{ manual: true }],
    limits: { timeoutSec: 5, retries: 0, maxConcurrent: 1, misfire: 'skip', ...limits },
    ai: { provider: 'fake', model: 'fake', temperature: 0.3 },
    io: { read: [], write: [] },
    actions: [],
  };
}

function action(overrides: Partial<ResolvedAction> = {}): ResolvedAction {
  return {
    index: 0,
    id: 'fetch',
    name: '抓取',
    room: 'news-house',
    params: {},
    io: { read: [], write: [] },
    capabilities: CapabilitySet.unrestricted(),
    ai: { provider: 'fake', model: 'fake', temperature: 0.3 },
    onError: 'stop',
    scriptPath: null,
    promptPath: null,
    ...overrides,
  };
}

/** 把一个 id → 函数 的映射装成执行器；没登记的 id 返回 null（模拟「没人实现这一步」）。 */
function executorOf(map: Record<string, ActionHandler>): ActionExecutor {
  return { resolve: (resolved) => map[resolved.id] ?? null };
}

async function forge(handlers: Record<string, ActionHandler> = {}, limits: Partial<AgentMetaV3['limits']> = {}) {
  const paths: HousePaths = await makeTempRoot('meow-runner-');
  const state = new AgentStateStore();
  state.ensure(['demo']);
  const logStore = new LogStore({ paths });
  const events = new EventBus();
  const published: Array<{ topic: string; payload: Record<string, unknown>; adminOnly?: boolean }> = [];
  const runner = new AgentRunner({
    paths,
    state,
    executor: executorOf(handlers),
    events,
    logs: new EventLog(logStore),
    hub: { publish: (topic, payload, options) => published.push({ topic, payload, adminOnly: options?.adminOnly }) },
  });
  return { paths, state, logStore, runner, events, published, meta: cat(limits) };
}

async function runRecord(paths: HousePaths, agentId = 'demo') {
  const dir = runsDir(paths, agentId);
  const { readdir } = await import('node:fs/promises');
  const files = (await readdir(dir)).filter((name) => name.endsWith('.md'));
  expect(files).toHaveLength(1);
  return readMd(path.join(dir, files[0]!));
}

describe('AgentRunner', () => {
  it('成功运行：写 schema 3 的运行记录，状态回 idle，输出进「标准输出」', async () => {
    const { paths, state, runner, meta } = await forge({
      fetch: (hooks: ActionRunHooks) => {
        hooks.log('完成 3 条');
        return [1, 2, 3];
      },
    });

    const result = await runner.run(meta, [action()], 'manual');

    expect(result.status).toBe('success');
    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe('完成 3 条');
    expect(result.actions[0]).toMatchObject({ id: 'fetch', status: 'success', outputCount: 3 });
    expect(state.get('demo')).toMatchObject({ state: 'idle', room: 'living-room', consecutiveFailures: 0 });

    const record = await runRecord(paths);
    expect(record.data.schema).toBe(3);
    expect(record.data.run_id).toBe(result.runId);
    expect(record.data.status).toBe('success');
    expect((record.data.actions as Array<{ id: string }>)[0]?.id).toBe('fetch');
    // 正文形状照旧：第一行标题、第二行摘要，老仓的运行记录页按这个取值
    expect(record.body.split('\n')[1]).toBe('完成 3 条');
  });

  it('上一步的输出是下一步的输入', async () => {
    const seen: unknown[] = [];
    const { runner, meta } = await forge({
      fetch: () => [1, 2, 3],
      summarize: (hooks: ActionRunHooks) => {
        seen.push(hooks.input);
        return { items: ['a', 'b'] };
      },
    });

    await runner.run(meta, [action(), action({ index: 1, id: 'summarize', name: '精选' })], 'manual');

    expect(seen).toEqual([[1, 2, 3]]);
  });

  it('onError: continue 的失败记为 partial，后面的照跑；stop 则整只猫 failed', async () => {
    const ran: string[] = [];
    const { runner, meta } = await forge({
      fetch: () => {
        throw new Error('源站 502');
      },
      later: () => {
        ran.push('later');
        return [];
      },
    });

    const partial = await runner.run(
      meta,
      [
        action({ onError: 'continue' }),
        action({ index: 1, id: 'later', name: '下一步', onError: 'continue' }),
      ],
      'manual',
    );
    expect(partial.status).toBe('partial');
    expect(ran).toEqual(['later']);
    expect(partial.actions[0]?.error).toContain('源站 502');
    expect(partial.actions[1]?.status).toBe('success');

    const stopped = await runner.run(
      meta,
      [action(), action({ index: 1, id: 'later', name: '下一步' })],
      'manual',
    );
    expect(stopped.status).toBe('failed');
    expect(stopped.actions[1]?.status).toBe('pending');
  });

  it('链、深度、父运行写入记录，并能从 lastRun 读回', async () => {
    const { runner, meta } = await forge({ fetch: () => [] });
    const result = await runner.run(meta, [action()], 'agent', {
      parentRunId: 'parent-run-1',
      chain: ['news-editor'],
      depth: 1,
    });

    expect(result).toMatchObject({ chain: ['news-editor'], depth: 1, parentRunId: 'parent-run-1' });
    expect(await runner.lastRun('demo')).toMatchObject({
      runId: result.runId,
      trigger: 'agent',
      chain: ['news-editor'],
      depth: 1,
      parentRunId: 'parent-run-1',
      summary: '（无输出）',
    });
  });

  it('直接触发时链路为空、父运行为 null', async () => {
    const { runner, meta } = await forge({ fetch: () => [] });
    await runner.run(meta, [action()], 'manual');
    expect(await runner.lastRun('demo')).toMatchObject({ chain: [], depth: 0, parentRunId: null });
  });

  it('run.started / run.finished 带摘要表格要的字段', async () => {
    const { runner, meta, logStore } = await forge({
      fetch: (hooks: ActionRunHooks) => {
        hooks.addUsage({ prompt: 12, completion: 7 });
        return [];
      },
    });

    await runner.run(meta, [action()], 'manual');
    await logStore.flush();

    const logs = await logStore.query({ agent: 'demo', limit: 20 });
    const started = logs.find((entry) => entry.type === 'run.started');
    const finished = logs.find((entry) => entry.type === 'run.finished');
    expect(started?.data).toMatchObject({ trigger: 'manual', chain: [], depth: 0, parent_run: null });
    expect(finished).toMatchObject({
      level: 'info',
      data: { status: 'success', tokens: { prompt: 12, completion: 7 } },
    });
    expect(typeof (finished?.data as { duration_ms?: unknown }).duration_ms).toBe('number');
  });

  it('连续三次失败后生病并发一次 agent.sick；partial 既不奖励也不累加', async () => {
    const { runner, state, events, meta } = await forge({
      fetch: () => {
        throw new Error('boom');
      },
    });
    const sick: unknown[] = [];
    events.on('agent.sick', (event) => sick.push(event.payload));

    for (let i = 0; i < 3; i += 1) await runner.run(meta, [action()], 'manual');

    expect(state.get('demo')).toMatchObject({ state: 'sick', consecutiveFailures: 3 });
    expect(sick).toHaveLength(1);

    // 第四次：仍在 sick，不再重复播报
    await runner.run(meta, [action()], 'manual');
    expect(sick).toHaveLength(1);
  });

  it('超时判 timeout，exit_code 为 null', async () => {
    const { runner, meta } = await forge(
      { fetch: () => new Promise((resolve) => setTimeout(() => resolve([]), 3000)) },
      { timeoutSec: 1 },
    );

    const result = await runner.run(meta, [action()], 'manual');

    expect(result.status).toBe('timeout');
    expect(result.exitCode).toBeNull();
    expect(result.actions[0]?.error).toMatch(/超时/);
  }, 15000);

  it('执行器不认识的动作判失败，不静默跳过', async () => {
    const { runner, meta } = await forge({});
    const result = await runner.run(meta, [action()], 'manual');
    expect(result.status).toBe('failed');
    expect(result.actions[0]?.error).toMatch(/没有可执行的脚本/);
  });

  it('运行中 activeAgents 有它，跑完清空', async () => {
    let during: string[] = [];
    const { runner, meta } = await forge({
      fetch: () => {
        during = runner.activeAgents();
        return [];
      },
    });

    await runner.run(meta, [action()], 'manual');

    expect(during).toEqual(['demo']);
    expect(runner.activeAgents()).toEqual([]);
  });

  it('agent.running / agent.finished 通过 hub 播出去', async () => {
    const { runner, meta, published } = await forge({ fetch: () => [] });
    await runner.run(meta, [action()], 'manual');
    expect(published.map((item) => item.topic)).toEqual(
      expect.arrayContaining(['agent.state', 'agent.running', 'agent.finished']),
    );
  });
});

describe('输出截断', () => {
  it('超长留头留尾，Error 那一行不会被切掉', () => {
    const head = 'Error: 提示词动作返回的不是 JSON\n    at runPromptOnly (run.mjs:2260:11)';
    const out = clipOutput(`${head}\n${'栈帧'.repeat(4000)}\nNode.js v22.23.5`);
    expect(out.length).toBeLessThan(MAX_OUTPUT + 100);
    expect(out.startsWith('Error: 提示词动作返回的不是 JSON')).toBe(true);
    expect(out).toContain('中间省略');
    expect(out.endsWith('Node.js v22.23.5')).toBe(true);
    expect(summarizeFailure(out, '（无输出）')).toContain('提示词动作返回的不是 JSON');
  });

  it('没超长就原样返回', () => {
    expect(clipOutput('ok')).toBe('ok');
  });
});
