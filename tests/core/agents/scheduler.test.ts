import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EventBus } from '../../../packages/core/src/events/bus.ts';
import { classifyRunHistory, expectedFirstRunToday, Scheduler } from '../../../packages/core/src/agents/scheduler.ts';
import type { AgentMetaV3, ResolvedAction, TriggerType } from '../../../packages/core/src/agents/types.ts';
import type { LogEntry } from '../../../packages/core/src/logs/store.ts';
import { makeTempRoot } from '../helpers.ts';

function cat(overrides: Partial<AgentMetaV3> = {}): AgentMetaV3 {
  return {
    schema: 3,
    id: 'demo',
    cat: { name: '测试猫', role: '测试员', breed: '短毛', palette: { coat: '#000', accent: '#fff' } },
    triggers: [{ manual: true }],
    ai: { provider: 'fake', model: 'fake', temperature: 0.3 },
    limits: { timeoutSec: 5, retries: 0, maxConcurrent: 1, misfire: 'skip' },
    io: { read: [], write: [] },
    actions: [{ id: 'fetch', mode: 'reference', params: {} }],
    ...overrides,
  };
}

/** 只关心「谁被叫起来、带了什么上下文」的假运行器。 */
function fakeRunner(record: Array<{ agentId: string; trigger: string; options: unknown }>, delayMs = 0) {
  return {
    async run(agent: AgentMetaV3, _actions: ResolvedAction[], trigger: TriggerType, options = {}) {
      record.push({ agentId: agent.id, trigger, options });
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return { status: 'success' } as never;
    },
  };
}

function registryOf(agents: AgentMetaV3[]) {
  return {
    list: () => agents,
    get: (id: string) => agents.find((agent) => agent.id === id),
    resolved: () => [],
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('Scheduler', () => {
  it('同一只猫的多次触发串行执行', async () => {
    const calls: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const runner = {
      async run(agent: AgentMetaV3) {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await sleep(30);
        running -= 1;
        calls.push(agent.id);
        return { status: 'success' } as never;
      },
    };
    const scheduler = new Scheduler({
      registry: registryOf([cat()]),
      runner,
      dataDir: path.join((await makeTempRoot('meow-sched-')).data),
      watch: false,
      logStore: undefined,
    });

    await Promise.all([
      scheduler.enqueue('demo', 'manual'),
      scheduler.enqueue('demo', 'manual'),
      scheduler.enqueue('demo', 'manual'),
    ]);

    expect(maxRunning).toBe(1);
    expect(calls).toHaveLength(3);
    await scheduler.stop();
  });

  it('失败按 retries 重试；成功即收手', async () => {
    const attempts: string[] = [];
    const runner = {
      async run() {
        attempts.push('x');
        return { status: attempts.length < 3 ? 'failed' : 'success' } as never;
      },
    };
    const scheduler = new Scheduler({
      registry: registryOf([cat({ limits: { timeoutSec: 5, retries: 2, maxConcurrent: 1, misfire: 'skip' } })]),
      runner,
      dataDir: (await makeTempRoot('meow-sched-')).data,
      watch: false,
    });

    await scheduler.enqueue('demo', 'manual');

    expect(attempts).toHaveLength(3);
    await scheduler.stop();
  });

  it('名册里没有这只猫：记 trigger.skipped 并返回 null', async () => {
    const logged: string[] = [];
    const scheduler = new Scheduler({
      registry: registryOf([]),
      runner: fakeRunner([]),
      dataDir: (await makeTempRoot('meow-sched-')).data,
      watch: false,
      logs: { record: (type: string) => logged.push(type) } as never,
    });

    expect(await scheduler.enqueue('ghost', 'manual')).toBeNull();
    expect(logged).toContain('trigger.skipped');
    await scheduler.stop();
  });

  it('数据文件落盘触发 channel: 事件，同一频道只叫一次', async () => {
    const calls: Array<{ agentId: string; trigger: string }> = [];
    const published: string[] = [];
    const paths = await makeTempRoot('meow-sched-');
    const scheduler = new Scheduler({
      registry: registryOf([
        cat({ id: 'listener', triggers: [{ event: 'channel:news' }] }),
        cat({ id: 'other', triggers: [{ event: 'channel:finance' }] }),
      ]),
      runner: fakeRunner(calls as never),
      dataDir: paths.data,
      debounceMs: 10,
      watch: false,
      hub: { publish: (topic) => published.push(topic) },
    });

    scheduler.notifyDataFile(path.join(paths.data, 'channels', 'news', '2026-12-09', '080000-a.md'));
    scheduler.notifyDataFile(path.join(paths.data, 'channels', 'news', '2026-12-09', '080001-b.md'));
    await sleep(60);

    expect(calls).toEqual([{ agentId: 'listener', trigger: 'event', options: {} }]);
    expect(published).toEqual(['data.changed']);
    await scheduler.stop();
  });

  it('非 inbox/channels 区域（如 outbox）的路径不触发频道事件', async () => {
    const calls: Array<{ agentId: string }> = [];
    const paths = await makeTempRoot('meow-sched-');
    const scheduler = new Scheduler({
      registry: registryOf([cat({ id: 'listener', triggers: [{ event: 'channel:outbox' }] })]),
      runner: fakeRunner(calls as never),
      dataDir: paths.data,
      debounceMs: 10,
      watch: false,
    });

    scheduler.notifyDataFile(path.join(paths.data, 'outbox', '2026-12-19', 'x.md'));
    await sleep(60);

    expect(calls).toEqual([]);
    await scheduler.stop();
  });

  it('start 只监听 inbox，不监听 channels（避免历史文件耗尽 inotify watch）', async () => {
    const paths = await makeTempRoot('meow-sched-');
    await mkdir(path.join(paths.data, 'inbox'), { recursive: true });
    await mkdir(path.join(paths.data, 'channels', 'news', '2026-12-19'), { recursive: true });
    const scheduler = new Scheduler({
      registry: registryOf([cat()]),
      runner: fakeRunner([]),
      dataDir: paths.data,
    });

    scheduler.start();
    await sleep(400);

    const watcher = (scheduler as unknown as {
      watcher: { getWatched: () => Record<string, string[]> } | null;
    }).watcher;
    const dirs = Object.keys(watcher?.getWatched() ?? {}).map((dir) => dir.split(path.sep).join('/'));
    expect(dirs.some((dir) => dir.endsWith('/data/inbox'))).toBe(true);
    expect(dirs.some((dir) => dir.includes('/data/channels'))).toBe(false);

    await scheduler.stop();
  });

  it('watcher 报错（如 ENOSPC）降级为告警，不变成未捕获异常', async () => {
    const paths = await makeTempRoot('meow-sched-');
    await mkdir(path.join(paths.data, 'inbox'), { recursive: true });
    const logged: string[] = [];
    const scheduler = new Scheduler({
      registry: registryOf([cat()]),
      runner: fakeRunner([]),
      dataDir: paths.data,
      logs: { record: (type: string) => logged.push(type) } as never,
    });

    scheduler.start();
    await sleep(200);
    const watcher = (scheduler as unknown as {
      watcher: { emit: (event: string, error: Error) => boolean } | null;
    }).watcher;
    expect(() => watcher!.emit('error', new Error('ENOSPC: file watchers'))).not.toThrow();
    expect(logged).toContain('system.watch');

    await scheduler.stop();
  });

  it('agent.sick 触发订阅了 event 的猫，并把链与父运行传下去', async () => {
    const events = new EventBus();
    const logged: string[] = [];
    const calls: Array<{ agentId: string; options: unknown }> = [];
    const scheduler = new Scheduler({
      registry: registryOf([
        cat({ id: 'doctor-cat', triggers: [{ event: 'agent.sick' }] }),
        cat({ id: 'news-editor', triggers: [{ event: 'agent.sick' }] }),
      ]),
      runner: {
        async run(agent: AgentMetaV3, _actions: ResolvedAction[], _trigger: TriggerType, options = {}) {
          calls.push({ agentId: agent.id, options });
          return { status: 'success' } as never;
        },
      },
      dataDir: (await makeTempRoot('meow-sched-')).data,
      events,
      watch: false,
      logs: { record: (type: string) => logged.push(type) } as never,
    });
    scheduler.start();

    events.emit('agent.sick', { agentId: 'news-editor', runId: 'r1', consecutiveFailures: 3, chain: [] });
    await sleep(10);

    const doctor = calls.find((call) => call.agentId === 'doctor-cat');
    expect(doctor?.options).toMatchObject({
      parentRunId: 'r1',
      chain: ['news-editor'],
      depth: 1,
      authorizedTargets: ['news-editor'],
    });

    // 病猫自己不会再被叫起来；链里已有 doctor-cat 时也不会再叫它
    expect(calls.filter((call) => call.agentId === 'news-editor')).toHaveLength(0);
    events.emit('agent.sick', { agentId: 'news-editor', runId: 'r2', consecutiveFailures: 3, chain: ['doctor-cat'] });
    await sleep(10);
    expect(calls.filter((call) => call.agentId === 'doctor-cat')).toHaveLength(1);
    expect(logged).toContain('trigger.queued');
    await scheduler.stop();
  });
});

describe('misfire 补跑', () => {
  const now = new Date('2026-11-25T10:42:00+08:00'); // 2026-11-25 是周三
  const daily = cat({
    id: 'news-editor',
    triggers: [{ cron: '0 4 * * *' }, { cron: '30 9 * * *' }],
    limits: { timeoutSec: 900, retries: 0, maxConcurrent: 1, misfire: 'run_once' },
  });

  async function build(entries: LogEntry[], list: AgentMetaV3[] = [daily]) {
    const logs: string[] = [];
    const calls: string[] = [];
    const scheduler = new Scheduler({
      registry: registryOf(list),
      runner: {
        async run(agent: AgentMetaV3) {
          calls.push(agent.id);
          return { status: 'success' } as never;
        },
      },
      dataDir: (await makeTempRoot('meow-sched-')).data,
      watch: false,
      now: () => now,
      logStore: { query: async () => entries },
      logs: { record: (type: string) => logs.push(type) } as never,
    });
    return { scheduler, logs, calls };
  }

  it('当天第一班该跑的时刻从零点起算，周更限定日返回 null', () => {
    expect(expectedFirstRunToday('0 4 * * *', now)?.getHours()).toBe(4);
    expect(expectedFirstRunToday('30 9 * * *', now)?.getMinutes()).toBe(30);
    expect(expectedFirstRunToday('0 18 * * 1-5', now)?.getHours()).toBe(18);
    expect(expectedFirstRunToday('0 10 * * 1', now)).toBeNull();
  });

  it('今天一次都没跑：补一次并记 trigger.catchup，同一天只补一次', async () => {
    const { scheduler, logs, calls } = await build([]);
    expect(await scheduler.catchUpMissed()).toEqual(['news-editor']);
    await sleep(10);
    expect(calls).toEqual(['news-editor']);
    expect(logs).toContain('trigger.catchup');
    expect(await scheduler.catchUpMissed()).toEqual([]);
    await scheduler.stop();
  });

  it('已经跑完过（含 09:30 兜底班次）就不补', async () => {
    const { scheduler, logs, calls } = await build([
      { ts: '2026-11-25T01:30:00.000Z', type: 'run.started', level: 'info', data: {} },
      { ts: '2026-11-25T01:32:00.000Z', type: 'run.finished', level: 'info', data: { status: 'success' } },
    ]);
    expect(await scheduler.catchUpMissed()).toEqual([]);
    expect(calls).toEqual([]);
    expect(logs).not.toContain('trigger.catchup');
    await scheduler.stop();
  });

  it('正在跑（超时窗口内）：先不补，下一轮再看', async () => {
    const { scheduler, calls } = await build([
      { ts: now.toISOString(), type: 'run.started', level: 'info', data: {} },
    ]);
    expect(await scheduler.catchUpMissed()).toEqual([]);
    expect(calls).toEqual([]);
    await scheduler.stop();
  });

  it('被部署掐掉的孤儿 run（超过超时窗口）照样补', async () => {
    const { scheduler, calls } = await build([
      { ts: '2026-11-25T01:30:00.000Z', type: 'run.started', level: 'info', data: {} },
    ]);
    expect(await scheduler.catchUpMissed()).toEqual(['news-editor']);
    await sleep(10);
    expect(calls).toEqual(['news-editor']);
    await scheduler.stop();
  });

  it('misfire: skip 的猫不参与补跑', async () => {
    const skip = { ...daily, limits: { ...daily.limits, misfire: 'skip' as const } };
    const { scheduler, calls } = await build([], [skip]);
    expect(await scheduler.catchUpMissed()).toEqual([]);
    expect(calls).toEqual([]);
    await scheduler.stop();
  });

  it('classifyRunHistory：跑完过 / 正在跑 / 孤儿 / 没跑过', () => {
    const nowMs = now;
    expect(
      classifyRunHistory([{ ts: now.toISOString(), type: 'run.finished', level: 'info', data: {} }], {
        now: nowMs,
        timeoutSec: 900,
      }),
    ).toBe('done');
    expect(
      classifyRunHistory([{ ts: now.toISOString(), type: 'run.started', level: 'info', data: {} }], {
        now: nowMs,
        timeoutSec: 900,
      }),
    ).toBe('running');
    expect(
      classifyRunHistory([{ ts: '2026-11-25T01:00:00.000Z', type: 'run.started', level: 'info', data: {} }], {
        now: nowMs,
        timeoutSec: 900,
      }),
    ).toBe('none');
    expect(classifyRunHistory([], { now: nowMs, timeoutSec: 900 })).toBe('none');
  });
});

describe('动态 cron（周报送达时刻）', () => {
  it('配置注入的 cron 随 reload 重建；agent 不存在或表达式非法只记错误，不抛', async () => {
    const logs: string[] = [];
    let schedule = { id: 'weekly-delivery', agent: 'siamese', cron: '0 15 * * 3' };
    const scheduler = new Scheduler({
      registry: registryOf([cat({ id: 'siamese' })]),
      runner: fakeRunner([]),
      dataDir: (await makeTempRoot('meow-sched-')).data,
      watch: false,
      dynamicCron: () => [schedule],
      logs: { record: (type: string) => logs.push(type) } as never,
    });

    expect(() => scheduler.reloadDynamicCron()).not.toThrow();

    // 改成周四 9 点：旧的 job 必须被停掉，不能两个时刻都响
    schedule = { id: 'weekly-delivery', agent: 'siamese', cron: '0 9 * * 4' };
    scheduler.reloadDynamicCron();

    const broken = new Scheduler({
      registry: registryOf([]),
      runner: fakeRunner([]),
      dataDir: (await makeTempRoot('meow-sched-')).data,
      watch: false,
      dynamicCron: () => [
        { id: 'bad', agent: 'missing', cron: '0 9 * * 4' },
        { id: 'worse', agent: 'missing', cron: '不是 cron' },
      ],
      logs: { record: (type: string) => logs.push(type) } as never,
    });
    expect(() => broken.reloadDynamicCron()).not.toThrow();
    expect(logs.filter((type) => type === 'system.reload')).toHaveLength(2);

    await scheduler.stop();
    await broken.stop();
  });
});
