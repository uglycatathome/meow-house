import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DeliveryDeferredError, OutboxService } from '../../../packages/core/src/delivery/outbox.ts';
import { EventLog } from '../../../packages/core/src/logs/logger.ts';
import { LogStore, localDate } from '../../../packages/core/src/logs/store.ts';
import { makeTempRoot } from '../helpers.ts';

async function fixture() {
  const paths = await makeTempRoot('meow-test-outbox-');
  return { paths, service: new OutboxService({ paths }) };
}

/** 带日志的夹具：投递重试的记账要和真失败区分开，得看落盘的 jsonl。 */
async function fixtureWithLogs() {
  const paths = await makeTempRoot('meow-test-outbox-');
  const logStore = new LogStore({ paths });
  const service = new OutboxService({ paths, logs: new EventLog(logStore) });
  const readLog = async () => {
    await logStore.flush();
    return readFile(path.join(paths.data, 'logs', `${localDate(new Date())}.jsonl`), 'utf8').catch(() => '');
  };
  return { paths, service, readLog };
}

const batch = {
  id: '2026-11-14-owner',
  username: 'owner',
  deliverer: 'hook',
  target: 'https://example.com/hook',
  channels: ['news-invest'],
  itemCount: 2,
  markdown: '# 日报\n\n内容',
};

describe('OutboxService', () => {
  it('入队幂等：同一天同用户只生成一次', async () => {
    const { service } = await fixture();
    expect(await service.enqueue(batch)).toBe(true);
    expect(await service.enqueue(batch)).toBe(false);
    const pending = await service.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.username).toBe('owner');
  });

  it('发送成功后移入 sent 并记录投递', async () => {
    const { paths, service } = await fixture();
    await service.enqueue(batch);
    await service.deliver(batch.id, { deliverer: 'hook', send: async () => undefined });
    expect(await service.pending()).toHaveLength(0);

    const sentFile = path.join(paths.data, 'sent', '2026-11', `${batch.id}.md`);
    const raw = await readFile(sentFile, 'utf8');
    expect(raw).toContain('status: sent');
    expect(raw).toContain('deliveries');
  });

  it('非日期开头的 id（健康提醒）也按月归档，不生成畸形目录', async () => {
    const { paths, service } = await fixture();
    const health = {
      ...batch,
      id: 'health-2026-11-25-admin',
      channels: ['health'],
      markdown: '# 健康提醒\n\n需要关注',
    };
    await service.enqueue(health);
    await service.deliver(health.id, { deliverer: 'hook', send: async () => undefined });

    const sentFile = path.join(paths.data, 'sent', '2026-11', `${health.id}.md`);
    expect(await readFile(sentFile, 'utf8')).toContain('status: sent');
    await expect(access(path.join(paths.data, 'sent', 'health-'))).rejects.toThrow();
    await expect(access(path.join(paths.data, 'outbox', 'health-202'))).rejects.toThrow();
  });

  it('发送失败累计 attempts 并保留在 outbox', async () => {
    const { service } = await fixture();
    await service.enqueue(batch);
    await expect(
      service.deliver(batch.id, {
        deliverer: 'hook',
        send: async () => {
          throw new Error('boom');
        },
      }),
    ).rejects.toThrow('boom');
    const pending = await service.pending();
    expect(pending[0]!.attempts).toBe(1);
    expect(pending[0]!.status).toBe('failed');
  });

  it('中间失败记 delivery.retry，attempts 用满才记 delivery.finished 失败', async () => {
    const { service, readLog } = await fixtureWithLogs();
    await service.enqueue(batch);
    const boom = async () => {
      throw new Error('fetch failed');
    };

    await expect(service.deliver(batch.id, { deliverer: 'hook', send: boom })).rejects.toThrow('fetch failed');
    const afterFirst = await readLog();
    expect(afterFirst).toContain('"delivery.retry"');
    expect(afterFirst).not.toContain('"delivery.finished"');
    expect(afterFirst).toContain('"level":"warn"');

    await expect(
      service.deliver(batch.id, { deliverer: 'hook', send: async () => undefined }),
    ).resolves.toBeUndefined();
    const afterRetry = await readLog();
    expect(afterRetry).toContain('"delivery.finished","level":"info"');
    expect(afterRetry).not.toContain('"delivery.finished","level":"error"');
  });

  it('连续失败到上限时投递失败只记一次 error', async () => {
    const { service, readLog } = await fixtureWithLogs();
    await service.enqueue(batch);
    const boom = async () => {
      throw new Error('fetch failed');
    };
    for (let i = 0; i < 3; i += 1) {
      await expect(service.deliver(batch.id, { deliverer: 'hook', send: boom })).rejects.toThrow();
    }
    const log = await readLog();
    expect(log.match(/"delivery\.finished","level":"error"/g)).toHaveLength(1);
    expect(await service.pending()).toHaveLength(0);
  });

  it('渠道推迟（额度用完）不烧 attempts，状态回 pending', async () => {
    const { service, readLog } = await fixtureWithLogs();
    await service.enqueue(batch);
    await expect(
      service.deliver(batch.id, {
        deliverer: 'wechat',
        send: async () => {
          throw new DeliveryDeferredError('今日额度用完');
        },
      }),
    ).rejects.toThrow('DEFERRED');

    const [pending] = await service.pending();
    expect(pending).toMatchObject({ status: 'pending', attempts: 0 });
    expect(await readLog()).toContain('"delivery.deferred"');
  });

  it('replacePending：未发出就换内容，已发出则跳过', async () => {
    const { service } = await fixture();
    expect(await service.replacePending(batch)).toBe('created');
    expect(await service.replacePending({ ...batch, itemCount: 5, markdown: '# 新版' })).toBe('replaced');
    const stored = await service.get(batch.id);
    expect(stored?.itemCount).toBe(5);
    expect(stored?.markdown).toBe('# 新版');

    await service.deliver(batch.id, { deliverer: 'hook', send: async () => undefined });
    expect(await service.replacePending({ ...batch, markdown: '# 更晚' })).toBe('skipped');
  });

  it('pending 默认只给到点的批次，dueOnly=false 全给', async () => {
    const { service } = await fixture();
    await service.enqueue({ ...batch, id: '2026-11-20-owner', deliverAt: '2026-11-20T08:00:00.000Z' });
    const early = await service.pending({ now: new Date('2026-11-20T07:00:00.000Z') });
    expect(early).toHaveLength(0);
    expect(await service.pending({ dueOnly: false })).toHaveLength(1);
    expect(await service.pending({ now: new Date('2026-11-20T08:00:01.000Z') })).toHaveLength(1);
  });

  it('deliver_at 坏掉时当作已到点，不堵队列', async () => {
    const { service } = await fixture();
    await service.enqueue({ ...batch, id: '2026-11-21-owner', deliverAt: 'not-a-date' });
    expect(await service.pending()).toHaveLength(1);
  });

  it('latestProductForUser / recentSent 只读自己那一份', async () => {
    const { service } = await fixture();
    await service.enqueue({ ...batch, markdown: '# 日报 2026-11-14' });
    expect((await service.latestProductForUser('owner', 'news-invest'))?.markdown).toContain('2026-11-14');
    expect(await service.latestProductForUser('other', 'news-invest')).toBeNull();
    expect(await service.latestProductForUser('owner', 'daily-digest')).toBeNull();

    await service.deliver(batch.id, { deliverer: 'hook', send: async () => undefined });
    const recent = await service.recentSent('owner', { days: 3650 });
    expect(recent).toHaveLength(1);
    expect(recent[0]!.markdown).toContain('2026-11-14');
  });
});
