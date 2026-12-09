import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DataService } from '../../../packages/core/src/data/dataService.ts';
import { DedupeIndex } from '../../../packages/core/src/data/dedupe.ts';
import { Indexer } from '../../../packages/core/src/data/indexer.ts';
import { runHousekeeping } from '../../../packages/core/src/data/housekeeping.ts';
import { makeTempRoot } from '../helpers.ts';

async function fixture() {
  const paths = await makeTempRoot('meow-test-hk-');
  const dedupe = new DedupeIndex(path.join(paths.data, 'index', 'dedupe.md'));
  await dedupe.load();
  const service = new DataService({ paths, dedupe });
  return { paths, dedupe, service };
}

describe('housekeeping', () => {
  it('清理过期 inbox，保留近期内容，并重建索引', async () => {
    const { paths, service, dedupe } = await fixture();
    await service.write(
      { agentId: 'news-editor', io: { read: [], write: ['news-feed'] } },
      { zone: 'inbox', channel: 'news-feed', body: 'old', dedupe_key: 'sha1:old' },
    );
    const indexer = new Indexer({
      paths,
      dedupe,
      channels: [{ id: 'news-feed', title: '素材', zone: 'inbox' }],
    });

    const result = await runHousekeeping({
      paths,
      indexer,
      now: new Date(Date.now() + 8 * 24 * 3600 * 1000),
    });
    expect(result.removed).toBe(1);
    expect(await service.list({ zone: 'inbox' })).toHaveLength(0);
    // 记录删了，去重键要留着，否则同一篇内容第二天还能再进来
    expect(dedupe.has('sha1:old')).toBe(true);
  });

  it('重建索引保留去重键，后续写入仍被判重', async () => {
    const { paths, service, dedupe } = await fixture();
    await service.write(
      { agentId: 'news-editor', io: { read: [], write: ['news-feed'] } },
      { zone: 'inbox', channel: 'news-feed', body: 'x', dedupe_key: 'sha1:keep' },
    );
    const indexer = new Indexer({
      paths,
      dedupe,
      channels: [{ id: 'news-feed', title: '素材', zone: 'inbox' }],
    });

    await indexer.rebuild();
    expect(dedupe.has('sha1:keep')).toBe(true);

    const reloaded = new DedupeIndex(path.join(paths.data, 'index', 'dedupe.md'));
    await reloaded.load();
    expect(reloaded.has('sha1:keep')).toBe(true);

    await expect(
      service.write(
        { agentId: 'news-editor', io: { read: [], write: ['news-feed'] } },
        { zone: 'inbox', channel: 'news-feed', body: 'y', dedupe_key: 'sha1:keep' },
      ),
    ).rejects.toMatchObject({ code: 'duplicate' });
  });

  it('重建索引会写出 channels.md', async () => {
    const { paths, service, dedupe } = await fixture();
    await service.write(
      { agentId: 'news-editor', io: { read: [], write: ['daily-digest'] } },
      { zone: 'channels', channel: 'daily-digest', body: '## 标题', title: '要闻' },
    );
    const indexer = new Indexer({
      paths,
      dedupe,
      channels: [{ id: 'daily-digest', title: '要闻', zone: 'channels' }],
    });
    await indexer.rebuild();
    const raw = await readFile(path.join(paths.data, 'index', 'channels.md'), 'utf8');
    expect(raw).toContain('daily-digest');
    expect(raw).toContain('要闻');
  });

  it('抓取留痕 30 天就归档，普通频道仍留 90 天', async () => {
    const { paths, service, dedupe } = await fixture();
    const io = { agentId: 'news-editor', io: { read: [], write: ['news-raw', 'news-invest'] } };
    await service.write(io, { zone: 'channels', channel: 'news-raw', body: '- [标题](https://a/1)' });
    await service.write(io, { zone: 'channels', channel: 'news-invest', body: '## 投资' });
    const indexer = new Indexer({
      paths,
      dedupe,
      channels: [
        { id: 'news-raw', title: '抓取留痕', zone: 'channels' },
        { id: 'news-invest', title: '投资', zone: 'channels' },
      ],
    });

    const result = await runHousekeeping({
      paths,
      indexer,
      now: new Date(Date.now() + 40 * 24 * 3600 * 1000),
    });
    expect(result.archived).toBe(1);
    const remaining = await service.list({ zone: 'channels' });
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.channel).toBe('news-invest');
  });

  it('retention: forever 永不归档', async () => {
    const { paths, service, dedupe } = await fixture();
    await service.write(
      { agentId: 'news-editor', io: { read: [], write: ['keep-forever'] } },
      { zone: 'channels', channel: 'keep-forever', body: '## 永久', retention: 'forever' },
    );
    const indexer = new Indexer({
      paths,
      dedupe,
      channels: [{ id: 'keep-forever', title: '永久', zone: 'channels' }],
    });
    const result = await runHousekeeping({
      paths,
      indexer,
      now: new Date(Date.now() + 400 * 24 * 3600 * 1000),
    });
    expect(result.archived).toBe(0);
    expect(await service.list({ zone: 'channels' })).toHaveLength(1);
  });
});
