import { describe, expect, it } from 'vitest';
import type { ConfigStore } from '../../../packages/core/src/config/configStore.ts';
import {
  HealthReporter,
  buildHealthReport,
  extractAttention,
} from '../../../packages/core/src/health/reporter.ts';
import type { EventLog } from '../../../packages/core/src/logs/logger.ts';
import type { LogStore } from '../../../packages/core/src/logs/store.ts';

const summaryWithIssues = [
  '# meow-house 运行日志 2026-11-15',
  '',
  '- 运行：3 次（成功 0 / 失败或超时 3）',
  '',
  '## 需要关注',
  '',
  '- tabby 当日失败 3 次',
  '- 存在越权拒绝调用 1 次',
  '',
].join('\n');

const summaryClean = ['# meow-house 运行日志 2026-11-15', '', '## 需要关注', '', '- 无', ''].join('\n');

function setup(
  opts: {
    summary?: string;
    users?: Array<{ username: string; role: string; status: string }>;
    subs?: Array<{ username: string; enabled: boolean; deliverer: string; target: string }>;
    hour?: number;
    /** false = 队列里已经有这一天的一份，enqueue 幂等返回未新建 */
    created?: boolean;
  } = {},
) {
  const enqueued: Array<Record<string, unknown>> = [];
  const events: string[] = [];
  const config = {
    getUsers: () =>
      opts.users ?? [
        { username: 'dev', role: 'admin', status: 'active' },
        { username: 'dev2', role: 'member', status: 'active' },
      ],
    getSubscriptions: () =>
      opts.subs ?? [{ username: 'dev', enabled: true, deliverer: 'webhook', target: 'https://example.com/hook' }],
  } as unknown as ConfigStore;
  const outbox = {
    enqueue: async (batch: Record<string, unknown>) => {
      enqueued.push(batch);
      return opts.created ?? true;
    },
  };
  const summaryCalls: unknown[][] = [];
  const logStore = {
    summary: async (...args: unknown[]) => {
      summaryCalls.push(args);
      return opts.summary ?? summaryWithIssues;
    },
  } as unknown as LogStore;
  const logs = { record: (type: string) => events.push(type) } as unknown as EventLog;
  const now = () => new Date(`2026-11-16T0${opts.hour ?? 9}:00:00`);
  const reporter = new HealthReporter({ config, outbox, logStore, logs, now, reportHour: 8 });
  return { reporter, enqueued, events, summaryCalls };
}

describe('HealthReporter', () => {
  it('只解析需要关注下的有效条目', () => {
    expect(extractAttention(summaryWithIssues)).toEqual(['tabby 当日失败 3 次', '存在越权拒绝调用 1 次']);
    expect(extractAttention(summaryClean)).toEqual([]);
    expect(extractAttention('# 没有该小节')).toEqual([]);
  });

  it('报告包含问题列表与摘要正文', () => {
    const markdown = buildHealthReport('2026-11-15', summaryWithIssues, ['tabby 当日失败 3 次']);
    expect(markdown).toContain('# meow-house 健康提醒 2026-11-15');
    expect(markdown).toContain('- tabby 当日失败 3 次');
    expect(markdown).toContain('## 日志摘要');
  });

  it('未到 8 点直接跳过', async () => {
    const { reporter, enqueued, events } = setup({ hour: 7 });
    expect((await reporter.run()).status).toBe('skipped');
    expect(enqueued).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it('无异常只记 health.ok，不产生 outbox', async () => {
    const { reporter, enqueued, events } = setup({ summary: summaryClean });
    expect((await reporter.run()).status).toBe('ok');
    expect(enqueued).toHaveLength(0);
    expect(events).toEqual(['health.ok']);
  });

  it('有异常时按管理员订阅入队并记录 health.report', async () => {
    const { reporter, enqueued, events } = setup();
    const result = await reporter.run();
    expect(result).toMatchObject({ status: 'reported', date: '2026-11-15', recipients: ['dev'] });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      id: 'health-2026-11-15-dev',
      username: 'dev',
      deliverer: 'webhook',
      target: 'https://example.com/hook',
    });
    expect(String(enqueued[0]!.markdown)).toContain('tabby 当日失败 3 次');
    expect(events).toContain('health.report');
  });

  it('非管理员订阅不会收到健康提醒', async () => {
    const { reporter, enqueued } = setup({
      subs: [{ username: 'dev2', enabled: true, deliverer: 'webhook', target: 'https://example.com/hook' }],
    });
    const result = await reporter.run();
    expect(result.status).toBe('reported');
    expect(result.recipients).toEqual([]);
    expect(enqueued).toHaveLength(0);
  });

  it('队列里已有一份时只记 info，不再刷健康提醒（重启不该刷屏）', async () => {
    const { reporter, events } = setup({ created: false });
    const result = await reporter.run();
    expect(result.recipients).toEqual([]);
    expect(events).toContain('health.exists');
    expect(events).not.toContain('health.report');
  });

  it('同一天重复执行不会重复入队', async () => {
    const { reporter, enqueued } = setup();
    await reporter.run();
    expect((await reporter.run()).status).toBe('skipped');
    expect(enqueued).toHaveLength(1);
  });

  it('读昨天摘要时必须要求重算：跨零点的恢复证据在今天的文件里', async () => {
    const { reporter, summaryCalls } = setup();
    await reporter.run();
    expect(summaryCalls[0]).toEqual(['2026-11-15', { fresh: true }]);
  });

  it('停用的订阅不发，停用的管理员也不发', async () => {
    const { reporter, enqueued } = setup({
      users: [{ username: 'dev', role: 'admin', status: 'disabled' }],
    });
    await reporter.run();
    expect(enqueued).toHaveLength(0);
  });
});
