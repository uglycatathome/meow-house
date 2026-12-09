import { describe, expect, it } from 'vitest';
import type { OutboxBatch } from '../../../packages/core/src/delivery/outbox.ts';
import { pickOverdue, startDeliveryWatchdog } from '../../../packages/core/src/delivery/watchdog.ts';

const NOW = Date.parse('2026-11-24T01:00:00.000Z');

function batch(overrides: Partial<OutboxBatch> = {}): OutboxBatch {
  return {
    id: '2026-11-24-admin',
    username: 'admin',
    deliverer: 'wechat',
    target: '微信',
    channels: ['daily-digest'],
    itemCount: 2,
    markdown: '',
    status: 'pending',
    attempts: 0,
    createdAt: '2026-11-23T20:30:00.000Z',
    deliverAt: '2026-11-24T00:00:00.000Z',
    ...overrides,
  };
}

describe('送信兜底 pickOverdue', () => {
  it('到点超过 20 分钟、还没试过的才算漏跑', () => {
    expect(pickOverdue([batch()], NOW)).toHaveLength(1);
  });

  it('刚到点（20 分钟内）不动，留给邮差自己的班次', () => {
    const fresh = batch({ deliverAt: new Date(NOW - 5 * 60 * 1000).toISOString() });
    expect(pickOverdue([fresh], NOW)).toHaveLength(0);
  });

  it('已经试过的不碰，避免把重试次数烧掉', () => {
    expect(pickOverdue([batch({ attempts: 1 })], NOW)).toHaveLength(0);
  });

  it('已发送 / 投递中的跳过', () => {
    expect(pickOverdue([batch({ status: 'sent' }), batch({ status: 'sending' })], NOW)).toHaveLength(0);
  });

  it('deliver_at 坏掉时当作已到点，不让脏数据堵住队列', () => {
    expect(pickOverdue([batch({ deliverAt: 'not-a-date' })], NOW)).toHaveLength(1);
  });

  it('一小时冷却：刚被推迟过的批次不反复敲', () => {
    const recent = batch({
      deliveries: [{ deliverer: 'wechat', target: '微信', status: 'deferred', at: new Date(NOW - 10 * 60 * 1000).toISOString() }],
    });
    expect(pickOverdue([recent], NOW)).toHaveLength(0);
    const old = batch({
      deliveries: [{ deliverer: 'wechat', target: '微信', status: 'deferred', at: new Date(NOW - 2 * 60 * 60 * 1000).toISOString() }],
    });
    expect(pickOverdue([old], NOW)).toHaveLength(1);
  });
});

describe('送信兜底 watchdog', () => {
  it('有积压时叫一次邮差，并记 delivery.nudge', async () => {
    const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
    let nudged = 0;
    const dog = startDeliveryWatchdog({
      outbox: { pending: async () => [batch()] },
      nudge: async () => {
        nudged += 1;
      },
      logs: { record: (type, data) => events.push({ type, data }) },
      now: () => NOW,
      intervalMs: 60 * 60 * 1000,
    });
    const count = await dog.runNow();
    dog.stop();
    expect(count).toBe(1);
    expect(nudged).toBe(1);
    expect(events[0]).toMatchObject({ type: 'delivery.nudge', data: { reason: 'startup', pending: 1 } });
  });

  it('没有积压时不叫邮差', async () => {
    let nudged = 0;
    const dog = startDeliveryWatchdog({
      outbox: { pending: async () => [] },
      nudge: async () => {
        nudged += 1;
      },
      now: () => NOW,
      intervalMs: 60 * 60 * 1000,
    });
    expect(await dog.runNow()).toBe(0);
    dog.stop();
    expect(nudged).toBe(0);
  });

  it('叫不动邮差时记 error，且不让异常冒出去', async () => {
    const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
    const dog = startDeliveryWatchdog({
      outbox: { pending: async () => [batch()] },
      nudge: async () => {
        throw new Error('enqueue failed');
      },
      logs: { record: (type, data) => events.push({ type, data }) },
      now: () => NOW,
      intervalMs: 60 * 60 * 1000,
    });
    expect(await dog.runNow()).toBe(0);
    dog.stop();
    expect(events.at(-1)).toMatchObject({ data: { error: 'enqueue failed' } });
  });
});
