import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DedupeIndex } from '../../../packages/core/src/data/dedupe.ts';
import { makeTempDir } from '../helpers.ts';

async function fixture() {
  const root = await makeTempDir('meow-test-dedupe-');
  const file = path.join(root, 'data/index/dedupe.md');
  await mkdir(path.dirname(file), { recursive: true });
  return { file, dedupe: new DedupeIndex(file) };
}

describe('DedupeIndex', () => {
  it('兼容旧的两段格式并升级为三段格式', async () => {
    const { file, dedupe } = await fixture();
    await writeFile(file, 'sha1:legacy|20260101-000000-abcd\n', 'utf8');
    await dedupe.load();
    expect(dedupe.entries()).toEqual([['sha1:legacy', '20260101-000000-abcd', '']]);

    await dedupe.add('sha1:new', '20260101-000000-ef01', '2026-01-01T00:00:00.000Z');
    expect(await readFile(file, 'utf8')).toContain(
      'sha1:new|20260101-000000-ef01|2026-01-01T00:00:00.000Z',
    );
  });

  it('add 对已存在的键无副作用，不重复写行', async () => {
    const { file, dedupe } = await fixture();
    await dedupe.load();
    await dedupe.add('sha1:a', 'id-1', '2026-01-01T00:00:00.000Z');
    await dedupe.add('sha1:a', 'id-2', '2026-02-01T00:00:00.000Z');
    const raw = await readFile(file, 'utf8');
    expect(raw.trim().split('\n')).toHaveLength(1);
    expect(dedupe.entries()[0]![1]).toBe('id-1');
  });

  it('文件末行没有换行时追加不会粘连', async () => {
    const { file, dedupe } = await fixture();
    await writeFile(file, 'sha1:x|id-x|2026-01-01T00:00:00.000Z', 'utf8');
    await dedupe.load();
    await dedupe.add('sha1:y', 'id-y', '2026-01-02T00:00:00.000Z');
    const lines = (await readFile(file, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('sha1:y|id-y|2026-01-02T00:00:00.000Z');
  });

  it('pruneBefore 只删除带时间且早于截止时间的条目', async () => {
    const { file, dedupe } = await fixture();
    await writeFile(
      file,
      [
        'sha1:old|20260101-000000-0001|2026-01-01T00:00:00.000Z',
        'sha1:keep|20260101-000000-0002|2026-11-01T00:00:00.000Z',
        'sha1:notime|20260101-000000-0003|',
        '',
      ].join('\n'),
      'utf8',
    );
    await dedupe.load();

    const removed = await dedupe.pruneBefore('2026-10-01T00:00:00.000Z');
    expect(removed).toBe(1);
    expect(dedupe.entries().map(([key]) => key)).toEqual(['sha1:keep', 'sha1:notime']);
  });
});
