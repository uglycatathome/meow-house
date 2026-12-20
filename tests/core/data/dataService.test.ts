import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DataService } from '../../../packages/core/src/data/dataService.ts';
import { DedupeIndex } from '../../../packages/core/src/data/dedupe.ts';
import { makeTempRoot } from '../helpers.ts';

const io = { read: ['news-feed'], write: ['news-feed', 'daily-digest'] };

async function makeService(onWrite?: (file: string) => void) {
  const paths = await makeTempRoot('meow-test-data-');
  const dedupe = new DedupeIndex(path.join(paths.data, 'index', 'dedupe.md'));
  await dedupe.load();
  return { paths, dedupe, service: new DataService({ paths, dedupe, onWrite }) };
}

describe('DataService.write', () => {
  it('写入成功并产生可读的 MD 文件', async () => {
    const { service } = await makeService();
    const rec = await service.write(
      { agentId: 'news-editor', io },
      {
        zone: 'channels',
        channel: 'daily-digest',
        body: '## 标题\n内容',
        title: '今日要闻',
        dedupe_key: 'sha1:abc',
        source_url: 'https://example.com/a',
      },
    );
    expect(rec.status).toBe('ready');
    expect(rec.agent).toBe('news-editor');
    const reloaded = await service.getById(rec.id);
    expect(reloaded?.source_url).toBe('https://example.com/a');
    expect(reloaded?.body).toContain('## 标题');
  });

  it('越权写入被拒绝', async () => {
    const { service } = await makeService();
    await expect(
      service.write(
        { agentId: 'news-editor', io },
        { zone: 'channels', channel: 'investment', body: 'x' },
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('重复 dedupe_key 被拒绝', async () => {
    const { service } = await makeService();
    await service.write(
      { agentId: 'news-editor', io },
      { zone: 'inbox', channel: 'news-feed', body: 'a', dedupe_key: 'sha1:dup' },
    );
    await expect(
      service.write(
        { agentId: 'news-editor', io },
        { zone: 'inbox', channel: 'news-feed', body: 'b', dedupe_key: 'sha1:dup' },
      ),
    ).rejects.toMatchObject({ code: 'duplicate' });
  });

  it('非法频道名被拒绝', async () => {
    const { service } = await makeService();
    await expect(
      service.write(
        { agentId: 'news-editor', io: { read: [], write: ['*'] } },
        { zone: 'channels', channel: '../evil', body: 'x' },
      ),
    ).rejects.toMatchObject({ code: 'invalid' });
  });

  it('agent 不能写 outbox', async () => {
    const { service } = await makeService();
    await expect(
      service.write(
        { agentId: 'news-editor', io: { read: [], write: ['outbox'] } },
        { zone: 'outbox', channel: 'outbox', body: 'x' },
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('写盘成功后通知实际文件路径（频道事件走这里，不再依赖目录监听）', async () => {
    const written: string[] = [];
    const { paths, service } = await makeService((file) => written.push(file));
    await service.write(
      { agentId: 'news-editor', io },
      { zone: 'channels', channel: 'daily-digest', body: 'x', title: 'a' },
    );

    expect(written).toHaveLength(1);
    expect(path.relative(paths.data, written[0]!)).toMatch(/^channels[\\/]daily-digest[\\/]/);
  });

  it('写入被拒绝时不通知', async () => {
    const written: string[] = [];
    const { service } = await makeService((file) => written.push(file));
    await expect(
      service.write(
        { agentId: 'news-editor', io: { read: [], write: [] } },
        { zone: 'channels', channel: 'daily-digest', body: 'x' },
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });

    expect(written).toEqual([]);
  });
});

describe('DataService.list', () => {
  it('按频道过滤并按时间倒序，坏文件不影响其他记录', async () => {
    const { paths, service } = await makeService();
    await service.write(
      { agentId: 'a', io },
      { zone: 'channels', channel: 'daily-digest', body: '## 一', title: '一' },
    );
    await service.write(
      { agentId: 'a', io: { read: [], write: ['news-feed'] } },
      { zone: 'channels', channel: 'news-feed', body: '## 二', title: '二' },
    );

    const all = await service.list({ zone: 'channels' });
    expect(all).toHaveLength(2);

    const onlyDigest = await service.list({ zone: 'channels', channel: 'daily-digest' });
    expect(onlyDigest).toHaveLength(1);
    expect(onlyDigest[0]!.channel).toBe('daily-digest');

    // 故意塞一个坏文件，列表应跳过它而不是整体失败
    const dir = path.join(paths.data, 'channels', 'daily-digest', '2026-01-01');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'broken.md'), 'not a record', 'utf8');
    expect(await service.list({ zone: 'channels' })).toHaveLength(2);
  });

  it('limit 生效', async () => {
    const { service } = await makeService();
    await service.write({ agentId: 'a', io }, { zone: 'channels', channel: 'daily-digest', body: 'x', title: 'x' });
    await service.write({ agentId: 'a', io }, { zone: 'channels', channel: 'daily-digest', body: 'y', title: 'y' });
    expect(await service.list({ zone: 'channels', limit: 1 })).toHaveLength(1);
  });
});
