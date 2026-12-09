#!/usr/bin/env tsx
/**
 * P1 第 1 段的最小链路冒烟：抓不到任何东西也能跑，只用仓库里的示例目录。
 *
 * 做四件事并按顺序打印，任何一步失败直接非零退出：
 *   1. 把 config-example/ data-example/ 复制到临时根，加载配置
 *   2. 读出现有记录（验证老格式可读）
 *   3. 写一条新记录 → 重建索引 → 去重生效
 *   4. 清理临时目录，不留垃圾
 *
 * 用法：npm run smoke:p1
 */
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigStore } from '../packages/core/src/config/configStore.ts';
import { DataService } from '../packages/core/src/data/dataService.ts';
import { DedupeIndex } from '../packages/core/src/data/dedupe.ts';
import { Indexer } from '../packages/core/src/data/indexer.ts';
import { runHousekeeping } from '../packages/core/src/data/housekeeping.ts';
import { resolveHousePaths } from '../packages/core/src/paths.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = await mkdtemp(path.join(tmpdir(), 'meow-smoke-'));
const paths = resolveHousePaths(root);

try {
  await cp(path.join(repoRoot, 'config-example'), paths.config, { recursive: true });
  await cp(path.join(repoRoot, 'data-example'), paths.data, { recursive: true });

  const store = new ConfigStore({ paths, secret: 'smoke-secret' });
  await store.loadAll();
  console.log(`配置已加载：${store.getChannels().length} 个频道 / ${store.getSources().length} 个源`);

  const dedupe = new DedupeIndex(path.join(paths.data, 'index', 'dedupe.md'));
  await dedupe.load();
  const data = new DataService({ paths, dedupe });

  const seeded = await data.list({ zone: 'channels' });
  console.log(`样例记录：${seeded.length} 条（${seeded.map((r) => r.id).join(', ') || '无'}）`);

  const record = await data.write(
    { agentId: 'smoke-agent', io: { read: [], write: ['example-channel'] } },
    {
      zone: 'channels',
      channel: 'example-channel',
      title: '冒烟记录',
      body: '## 冒烟记录\n这是 smoke:p1 写下的临时记录。',
      dedupe_key: 'sha1:smoke-p1',
    },
  );
  console.log(`写入成功：${record.id}`);

  let dedupeBlocked = false;
  try {
    await data.write(
      { agentId: 'smoke-agent', io: { read: [], write: ['example-channel'] } },
      { zone: 'channels', channel: 'example-channel', body: '重复内容', dedupe_key: 'sha1:smoke-p1' },
    );
  } catch (error) {
    dedupeBlocked = (error as { code?: string }).code === 'duplicate';
  }
  if (!dedupeBlocked) throw new Error('去重没有生效：同一 dedupe_key 被写入了两次');
  console.log('去重生效：同 key 第二次写入被拒');

  const indexer = new Indexer({ paths, dedupe, channels: store.getChannels() });
  await indexer.rebuild();
  const housekeeping = await runHousekeeping({ paths, indexer });
  console.log(
    `索引已重建；清理结果 archived=${housekeeping.archived} removed=${housekeeping.removed}`,
  );

  console.log('smoke:p1 通过');
} finally {
  await rm(root, { recursive: true, force: true });
}
