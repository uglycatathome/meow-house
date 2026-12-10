import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AiService } from '../../../packages/core/src/ai/aiService.ts';
import { AiUsageLedger } from '../../../packages/core/src/ai/usage.ts';
import type { ConfigStore } from '../../../packages/core/src/config/configStore.ts';
import { DataService } from '../../../packages/core/src/data/dataService.ts';
import { DedupeIndex } from '../../../packages/core/src/data/dedupe.ts';
import { OutboxService } from '../../../packages/core/src/delivery/outbox.ts';
import { makeTempRoot } from '../helpers.ts';
import { CapabilitySet, PermissionError } from '../../../packages/core/src/permissions/capabilities.ts';

/**
 * P3 的第二道验收：**三处单点闸门真的拦得住**。
 *
 * 三处指的是 `DataService` / `AiService` / `Outbox`——它们各自是「数据落盘」「花钱」
 * 「替用户发信」的唯一入口。路由判不判无所谓，只要这三个地方判了，
 * 任何旁路（看门狗、健康报告、未来的 MCP 通道）都绕不过去。
 */

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

/** 只读 + 只写 news-raw 的插件；没有 ai / outbox 权限。 */
const narrow = CapabilitySet.from({ io: { read: ['news-raw'], write: ['news-raw'] }, permissions: [] });
const narrowActor = { agentId: 'narrow-cat', capabilities: narrow };

async function dataService() {
  const paths = await makeTempRoot('meow-gate-data-');
  const dedupe = new DedupeIndex(path.join(paths.data, 'index', 'dedupe.md'));
  await dedupe.load();
  return new DataService({ paths, dedupe });
}

async function aiServiceWithRecorder() {
  let calls = 0;
  const server = createServer((req, res) => {
    calls += 1;
    req.resume();
    req.on('end', () => {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  const paths = await makeTempRoot('meow-gate-ai-');
  const config = {
    resolveProvider: () => ({
      id: 'fake',
      base_url: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-test',
      default_model: 'fake',
      enabled: true,
      limits: { rpm: 60, timeoutSec: 5 },
    }),
    getSite: () => ({ runtime: { aiMonthlyBudgetUsd: 0 } }),
  } as unknown as ConfigStore;
  const service = new AiService({ config, usage: new AiUsageLedger({ paths }) });
  return { service, calls: () => calls };
}

async function outboxService() {
  const paths = await makeTempRoot('meow-gate-outbox-');
  return new OutboxService({ paths });
}

const batch = {
  id: 'daily-2026-12-10-owner',
  username: 'owner',
  deliverer: 'email',
  target: 'owner@example.com',
  channels: ['news-raw'],
  itemCount: 1,
  markdown: '# 今日要闻\n一条',
};

describe('DataService 是数据权限的唯一闸门', () => {
  it('没权限的频道写不进去，报错带能力名', async () => {
    const service = await dataService();
    const error = await service
      .write(narrowActor, { zone: 'channels', channel: 'news-invest', body: 'x' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PermissionError);
    expect(error).toMatchObject({ capability: 'data:write', target: 'news-invest' });
  });

  it('读也判：指定频道越权直接 403，不静默返回空数组', async () => {
    const service = await dataService();
    await service.write(narrowActor, { zone: 'channels', channel: 'news-raw', body: '一条' });

    await expect(service.list({ zone: 'channels', channel: 'news-invest' }, narrowActor)).rejects.toBeInstanceOf(
      PermissionError,
    );
    // 不给 channel = 「我能看的都给我」，只返回读得到的
    const scoped = await service.list({ zone: 'channels' }, narrowActor);
    expect(scoped.map((record) => record.channel)).toEqual(['news-raw']);
  });

  it('内核视角（不传 actor）不受某只猫的 io 限制', async () => {
    const service = await dataService();
    await service.write(narrowActor, { zone: 'channels', channel: 'news-raw', body: '一条' });
    const all = await service.list({ zone: 'channels', channel: 'news-invest' });
    expect(all).toEqual([]);
  });

  it('通配的 io 真的能写一族频道', async () => {
    const service = await dataService();
    const wide = { agentId: 'wide', capabilities: CapabilitySet.from({ io: { read: [], write: ['news-*'] }, permissions: [] }) };
    await expect(service.write(wide, { zone: 'channels', channel: 'news-invest', body: 'x' })).resolves.toBeTruthy();
    await expect(service.write(wide, { zone: 'channels', channel: 'invest-news', body: 'x' })).rejects.toMatchObject({
      code: 'forbidden',
    });
  });
});

describe('AiService 是 ai:call 的唯一闸门', () => {
  it('没 ai:call 就不发请求（先判再花钱，不是先花再报错）', async () => {
    const { service, calls } = await aiServiceWithRecorder();
    await expect(
      service.chat({ providerId: 'fake', messages: [{ role: 'user', content: 'hi' }] }, narrowActor),
    ).rejects.toMatchObject({ capability: 'ai:call' });
    expect(calls()).toBe(0);
  });

  it('有 ai:call 就正常调，内核自己不传 actor 也不受限', async () => {
    const { service, calls } = await aiServiceWithRecorder();
    const allowed = { agentId: 'x', capabilities: CapabilitySet.from({ io: { read: [], write: [] }, permissions: ['ai:call'] }) };
    await expect(service.chat({ providerId: 'fake', messages: [{ role: 'user', content: 'hi' }] }, allowed)).resolves.toMatchObject({
      content: 'ok',
    });
    await expect(service.chat({ providerId: 'fake', messages: [{ role: 'user', content: 'hi' }] })).resolves.toMatchObject({
      content: 'ok',
    });
    expect(calls()).toBe(2);
  });
});

describe('Outbox 的三档权限分开', () => {
  it('能写队列 ≠ 能读 ≠ 能替用户发信', async () => {
    const outbox = await outboxService();
    const writer = {
      agentId: 'writer',
      capabilities: CapabilitySet.from({ io: { read: [], write: [] }, permissions: ['outbox:write'] }),
    };
    const reader = {
      agentId: 'reader',
      capabilities: CapabilitySet.from({ io: { read: [], write: [] }, permissions: ['outbox:read'] }),
    };

    await expect(outbox.enqueue(batch, writer)).resolves.toBe(true);
    // 只读过队列的人读得到，但不能发
    await expect(outbox.get(batch.id, reader)).resolves.toMatchObject({ id: batch.id });
    await expect(
      outbox.deliver(batch.id, { deliverer: 'email', send: async () => undefined }, reader),
    ).rejects.toMatchObject({ capability: 'outbox:deliver' });
    // 只有写权限的人读队列也被拒
    await expect(outbox.get(batch.id, writer)).rejects.toMatchObject({ capability: 'outbox:read' });
    // 队列里的那封没有被发出去
    const pending = await outbox.pending({ dueOnly: false });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.status).toBe('pending');
  });

  it('没有 outbox 权限的插件入队直接被拒', async () => {
    const outbox = await outboxService();
    await expect(outbox.enqueue(batch, narrowActor)).rejects.toBeInstanceOf(PermissionError);
  });
});
