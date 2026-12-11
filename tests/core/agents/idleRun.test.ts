import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ActionLibrary } from '../../../packages/core/src/agents/actions.ts';
import { AgentRegistry } from '../../../packages/core/src/agents/registry.ts';
import { AgentRunner } from '../../../packages/core/src/agents/runner.ts';
import { Scheduler } from '../../../packages/core/src/agents/scheduler.ts';
import { AgentStateStore } from '../../../packages/core/src/agents/state.ts';
import { ConfigStore } from '../../../packages/core/src/config/configStore.ts';
import { EventBus } from '../../../packages/core/src/events/bus.ts';
import { EventLog } from '../../../packages/core/src/logs/logger.ts';
import { LogStore } from '../../../packages/core/src/logs/store.ts';
import { makeTempRoot, seedFromExamples } from '../helpers.ts';
import { writeAction, writeAgent } from './builders.ts';

/**
 * 第 4 段的验收：**内置猫以定义文件串起来能跑空转，`data/runs` 有记录**。
 *
 * 这里刻意走完整链路——`config-example/` 的频道与 provider → `actions/` 的库 →
 * `agents/` 的猫 → 名册 → 调度 → 运行器 → 运行记录，全部真读真写，
 * 只有「这一步到底干了什么」用一个空转函数代替（真正的抓取/归档在 P2 的插件里）。
 */
describe('空转：一只猫从定义到运行记录', () => {
  async function buildHouse() {
    const paths = await makeTempRoot('meow-idle-');
    await seedFromExamples(paths);

    const config = new ConfigStore({ paths, secret: 'test-master' });
    await config.loadAll();

    const actionsDir = path.join(paths.root, 'actions');
    const agentsDir = path.join(paths.root, 'agents');
    // 空转动作：什么都不做，只留一行输出，证明「跑过了」
    await writeAction(actionsDir, 'noop', {
      md: {
        id: 'noop',
        name: '空转一步',
        room: 'living-room',
        params: ['params:', '  - { key: channel, label: 频道, type: channel, required: true }'].join('\n'),
        io: 'io: { read: ["{{channel}}"], write: [] }',
      },
    });
    await writeAgent(agentsDir, 'idle-cat', {
      name: '布偶',
      breed: '布偶',
      actions: ['  - { id: noop, mode: reference, params: { channel: example-channel } }'],
      triggers: ['  - manual: true'],
      io: '{ read: [example-channel], write: [] }',
      ai: '{ provider: example-openai-compatible, model: example-model, temperature: 0.3 }',
    });

    const library = new ActionLibrary({
      dirs: [actionsDir, agentsDir],
      channelExists: (id) => config.getChannel(id) !== undefined,
      sourceExists: (id) => config.getSourcesRaw().some((source) => (source as { id: string }).id === id),
      providerExists: (id) => config.listProviders().some((provider) => (provider as { id: string }).id === id),
    });
    await library.load();
    const registry = new AgentRegistry({ dirs: [agentsDir], library });
    await registry.load();

    const state = new AgentStateStore();
    state.ensure(registry.list().map((agent) => agent.id));

    const logStore = new LogStore({ paths });
    const events = new EventBus();
    const published: string[] = [];
    const runner = new AgentRunner({
      paths,
      state,
      events,
      logs: new EventLog(logStore),
      executor: {
        resolve: (action) =>
          action.id === 'noop'
            ? (hooks) => {
                hooks.log(`空转完成：读到频道 ${action.io.read.join(',')}`);
                return undefined;
              }
            : null,
      },
      hub: { publish: (topic) => published.push(topic) },
    });
    const scheduler = new Scheduler({
      registry,
      runner,
      dataDir: paths.data,
      events,
      watch: false,
      logStore,
      logs: new EventLog(logStore),
    });

    return { paths, config, library, registry, state, runner, scheduler, logStore, published };
  }

  it('配置能加载，猫与 action 都被名册收下', async () => {
    const { registry, library, config } = await buildHouse();

    expect(config.getChannel('example-channel')).toBeDefined();
    expect(library.errorsList()).toEqual([]);
    expect(registry.errorList()).toEqual([]);
    expect(registry.get('idle-cat')?.cat.name).toBe('布偶');
    expect(registry.resolved('idle-cat')[0]).toMatchObject({ id: 'noop', onError: 'stop' });
  });

  it('调度起来跑一班：运行记录落到 data/runs，日志与状态都对', async () => {
    const { paths, runner, scheduler, state, logStore, published } = await buildHouse();
    scheduler.start();

    const result = await scheduler.enqueue('idle-cat', 'manual');
    await logStore.flush();
    await scheduler.stop();

    expect(result?.status).toBe('success');
    expect(result?.summary).toBe('空转完成：读到频道 example-channel');

    // 记录在 data/runs 下（不是 agents/<id>/runs）——后者随镜像重建就没了
    const record = await runner.lastRun('idle-cat');
    expect(record).toMatchObject({
      runId: result?.runId,
      status: 'success',
      trigger: 'manual',
      summary: '空转完成：读到频道 example-channel',
      chain: [],
      depth: 0,
      parentRunId: null,
    });
    expect(record?.actions[0]).toMatchObject({ id: 'noop', status: 'success' });

    const logs = await logStore.query({ agent: 'idle-cat', limit: 20 });
    expect(logs.map((entry) => entry.type)).toEqual(expect.arrayContaining(['trigger.queued', 'run.started', 'run.finished']));

    expect(state.get('idle-cat')).toMatchObject({ state: 'idle', consecutiveFailures: 0 });
    expect(published).toEqual(expect.arrayContaining(['agent.running', 'agent.finished']));
    expect(paths.data).toBeTruthy();
  });
});
