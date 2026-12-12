import { describe, expect, it } from 'vitest';
import { ctx } from '../../packages/sdk/src/index.ts';
import { createFakeHost } from '../../packages/testkit/src/fakeHost.ts';

/**
 * 假宿主：它替插件作者回答两个问题——
 * 「我只声明了这些权限，能做什么」与「内核会怎么回我」。
 *
 * 重点不是覆盖面，而是**形状**：路径、状态码、返回体与
 * `packages/core/src/routes/internal.ts` 一致，本地通过的插件装上不会换一种失败方式。
 */

describe('权限裁剪', () => {
  it('写没声明的频道被拒：错误里带 403 与 capability，且记进 denials', async () => {
    const host = createFakeHost({ permissions: ['data:write:digest'] });

    await expect(host.run(() => ctx.writeData({ zone: 'channels', channel: 'news-1', body: 'x' }))).rejects.toThrow(
      /403/,
    );
    expect(host.writes).toEqual([]);
    expect(host.denials).toEqual([{ kind: 'data:write', target: 'news-1' }]);

    const record = await host.run(() => ctx.writeData({ zone: 'channels', channel: 'digest', body: '今日' }));
    expect(record.channel).toBe('digest');
    expect(host.writes).toEqual([{ id: record.id, zone: 'channels', channel: 'digest', body: '今日' }]);
  });

  it('读只放行声明过的频道；通配按内核同一套规则展开', async () => {
    const host = createFakeHost({
      permissions: ['data:read:news-*'],
      records: [
        { channel: 'news-1', body: '一' },
        { channel: 'digest', body: '摘要' },
      ],
    });

    const items = await host.run(() => ctx.readData({ channel: 'news-1' }));
    expect(items.map((item) => item.body)).toEqual(['一']);

    await expect(host.run(() => ctx.readData({ channel: 'digest' }))).rejects.toThrow(/403/);
    expect(host.denials).toEqual([{ kind: 'data:read', target: 'digest' }]);
  });

  it('没声明 ai:call 就调不了模型', async () => {
    const host = createFakeHost({ permissions: [] });
    await expect(
      host.run(() => ctx.callAI({ messages: [{ role: 'user', content: '在吗' }] })),
    ).rejects.toThrow(/403/);
  });
});

describe('密钥', () => {
  it('声明了才读得到；读成功只记名字，不记明文', async () => {
    const host = createFakeHost({ permissions: ['secret:push-key'], secrets: { 'push-key': 's3cret' } });
    const value = await host.run(() => ctx.secret('push-key'));
    expect(value).toBe('s3cret');
    expect(host.secretsRead).toEqual(['push-key']);
  });

  it('没声明 → 403（即使房主根本没登记）；声明了但没登记 → 404', async () => {
    const undeclared = createFakeHost({ secrets: { 'push-key': 's3cret' } });
    await expect(undeclared.run(() => ctx.secret('push-key'))).rejects.toThrow(/403/);

    const notRegistered = createFakeHost({ permissions: ['secret:push-key'] });
    await expect(notRegistered.run(() => ctx.secret('push-key'))).rejects.toThrow(/404/);
  });
});

describe('模型与日志', () => {
  it('自定义回复与默认回显都能用，usage 有值', async () => {
    const host = createFakeHost({
      permissions: ['ai:call'],
      ai: (messages) => ({ content: `摘要：${messages.length} 条` }),
    });
    const result = await host.run(() =>
      ctx.callAI({
        messages: [
          { role: 'system', content: '你是编辑' },
          { role: 'user', content: '三篇文章' },
        ],
      }),
    );
    expect(result.content).toBe('摘要：2 条');
    expect(result.usage.prompt).toBeGreaterThan(0);
  });

  it('ctx.log / setState / 提示词都落到假宿主里', async () => {
    const host = createFakeHost({ permissions: [], prompt: '按 JSON 输出' });
    await host.run(async () => {
      await ctx.log('开始');
      await ctx.setState('working');
      expect(await ctx.prompt()).toBe('按 JSON 输出');
    }, { agentId: 'tabby' });

    expect(host.logs).toEqual([{ level: 'info', message: '开始' }]);
    expect(host.states.get('tabby')).toBe('working');
  });
});

describe('投递队列', () => {
  const batch = { id: 'batch-1', username: 'reader', deliverer: 'webhook', itemCount: 1, markdown: '正文' };

  it('入队 → 查 → 到点才出现；replace 覆盖未发的那一封', async () => {
    const host = createFakeHost({ permissions: ['outbox:write', 'outbox:read'] });
    const created = await host.run(() =>
      ctx.outbox.enqueue({ ...batch, channels: ['digest'], deliverAt: '2000-01-01T00:00:00.000Z' }),
    );
    expect(created.created).toBe(true);

    const replaced = await host.run(() =>
      ctx.outbox.enqueueOrReplace({ ...batch, itemCount: 2, markdown: '新正文', deliverAt: '2000-01-01T00:00:00.000Z' }),
    );
    expect(replaced).toEqual({ created: false, replaced: true });

    const pending = await host.run(() => ctx.outbox.pending());
    expect(pending).toHaveLength(1);
    expect((pending[0] as { markdown: string }).markdown).toBe('新正文');

    const future = createFakeHost({
      permissions: ['outbox:write', 'outbox:read'],
      batches: [{ ...batch, deliverAt: '2999-01-01T00:00:00.000Z' }],
    });
    expect(await future.run(() => ctx.outbox.pending())).toEqual([]);
    expect(await future.run(() => ctx.outbox.pending({ dueOnly: false }))).toHaveLength(1);
  });

  it('取不存在的邮件按内核口径返回 null（靠 404 判断）', async () => {
    const host = createFakeHost({ permissions: ['outbox:read'] });
    expect(await host.run(() => ctx.outbox.get('nope'))).toBeNull();

    const seeded = createFakeHost({ permissions: ['outbox:read'], batches: [batch] });
    expect((await seeded.run(() => ctx.outbox.get('batch-1')))?.markdown).toBe('正文');
  });

  it('投递要 outbox:deliver；发出去之后 status 变 sent', async () => {
    const withoutDeliver = createFakeHost({ permissions: ['outbox:read'], batches: [batch] });
    await expect(withoutDeliver.run(() => ctx.outbox.deliver('batch-1'))).rejects.toThrow(/403/);

    const host = createFakeHost({ permissions: ['outbox:deliver', 'outbox:read'], batches: [batch] });
    expect(await host.run(() => ctx.outbox.deliver('batch-1'))).toEqual({ ok: true });
    expect(host.deliveries).toHaveLength(1);
    expect(host.batches[0]?.status).toBe('sent');
  });
});

describe('与内核口径一致的边角', () => {
  it('没有可读频道时订阅名单为空（不泄露名单）', async () => {
    const host = createFakeHost({
      permissions: [],
      subscriptions: [{ username: 'reader', enabled: true }],
    });
    expect(await host.run(() => ctx.subscriptions())).toEqual([]);
  });

  it('只有主编猫能读「近期已发送」', async () => {
    const host = createFakeHost({ permissions: ['outbox:read'] });
    await expect(host.run(() => ctx.sentDigests('reader'), { agentId: 'tabby' })).rejects.toThrow(/403/);
    expect(await host.run(() => ctx.sentDigests('reader'), { agentId: 'digest-editor' })).toEqual([]);
  });

  it('协作类接口明确说「假宿主没实现」，而不是静默返回空', async () => {
    const host = createFakeHost({ permissions: [] });
    await expect(host.run(() => ctx.agents.list())).rejects.toThrow(/假宿主没有实现 \/agents/);
  });

  it('源列表按可读频道过滤', async () => {
    const host = createFakeHost({
      permissions: ['data:read:news-*'],
      sources: [
        { id: 's1', channel: 'news-1', type: 'rss', url: 'https://example.com/1' },
        { id: 's2', channel: 'digest', type: 'rss', url: 'https://example.com/2' },
      ],
    });
    expect((await host.run(() => ctx.getSources({}))).map((item) => item.id)).toEqual(['s1']);
    expect((await host.run(() => ctx.getSources({ channel: 'news-1' }))).map((item) => item.id)).toEqual(['s1']);
    await expect(host.run(() => ctx.getSources({ channel: 'digest' }))).rejects.toThrow(/403/);
  });
});
