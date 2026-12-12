import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigStore } from '../../packages/core/src/config/configStore.ts';
import { DataService } from '../../packages/core/src/data/dataService.ts';
import { DedupeIndex } from '../../packages/core/src/data/dedupe.ts';
import { Indexer } from '../../packages/core/src/data/indexer.ts';
import { runHousekeeping } from '../../packages/core/src/data/housekeeping.ts';
import { makeTempRoot, seedFromExamples } from './helpers.ts';

/**
 * P1 第 1 段的验收：**只用仓库里的 config-example/ + data-example/**，就能
 * 加载配置 → 读既有记录 → 重建索引 → 去重生效 → 清理不出错。
 *
 * 这个用例比单元测试更重要：它同时是「示例目录没过期」的守卫。
 * 谁改了 schema 却没改示例（或反过来），这里会先红。
 */
describe('config-example + data-example 最小链路', () => {
  it('加载配置、读记录、建索引、去重、清理都能跑通', async () => {
    const paths = await makeTempRoot('meow-test-example-');
    await seedFromExamples(paths);

    // 1. 配置：七个 md 全部能过 schema 校验
    const store = new ConfigStore({ paths, secret: 'example-secret' });
    await store.loadAll();
    expect(store.getChannels().map((c) => c.id)).toEqual(['example-inbox', 'example-channel']);
    expect(store.getSources('example-inbox').map((s) => s.id)).toEqual(['example-rss']);
    expect(store.getSite().site.name).toBe('Meow House');
    expect(store.getSite().delivery.daily).toEqual({ hour: 8, minute: 0 });
    expect(store.getSubscriptions().map((s) => s.username)).toEqual(['example-subscriber']);
    expect(store.getDeliverers().map((d) => d.id)).toEqual([
      'example-webhook',
      'example-serverchan',
      'example-plugin',
    ]);
    expect(store.getUsers().map((u) => u.username)).toEqual(['owner']);
    // 占位密文解不开 = configured:false，而不是抛错
    expect(store.listProviders()[0]).toMatchObject({ configured: false });

    // 2. 数据：既有记录能被解析（这条验证的是「老格式直接可读」）
    const dedupe = new DedupeIndex(path.join(paths.data, 'index', 'dedupe.md'));
    await dedupe.load();
    const data = new DataService({ paths, dedupe });
    const seeded = await data.list({ zone: 'channels' });
    expect(seeded).toHaveLength(1);
    expect(seeded[0]).toMatchObject({
      id: '20260101-080000-example',
      channel: 'example-channel',
      zone: 'channels',
    });

    // 3. 索引：能列出示例频道，且写出 index/channels.md 与 dedupe.md
    const indexer = new Indexer({ paths, dedupe, channels: store.getChannels() });
    await indexer.rebuild();
    const indexRaw = await readFile(path.join(paths.data, 'index', 'channels.md'), 'utf8');
    expect(indexRaw).toContain('example-channel');
    expect(indexRaw).toContain('20260101-080000-example');
    expect(existsSync(path.join(paths.data, 'index', 'dedupe.md'))).toBe(true);

    // 4. 写入 + 去重：新记录落盘，同 key 第二次被拒
    const io = { agentId: 'example-agent', io: { read: [], write: ['example-channel'] } };
    const written = await data.write(io, {
      zone: 'channels',
      channel: 'example-channel',
      title: '冒烟写入',
      body: '## 冒烟写入\n正文',
      dedupe_key: 'sha1:smoke',
    });
    expect(await data.getById(written.id)).not.toBeNull();
    await expect(
      data.write(io, { zone: 'channels', channel: 'example-channel', body: '重复', dedupe_key: 'sha1:smoke' }),
    ).rejects.toMatchObject({ code: 'duplicate' });

    // 5. 清理：永久保留的样例不被归档，索引仍可重建
    const result = await runHousekeeping({ paths, indexer });
    expect(result.archived).toBe(0);
    expect(result.removed).toBe(0);
    expect(await data.list({ zone: 'channels' })).toHaveLength(2);
  });
});
