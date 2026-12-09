import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readMd, writeMd } from '../../../packages/core/src/lib/mdFile.ts';

const { renameMock } = vi.hoisted(() => ({ renameMock: vi.fn() }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rename: renameMock };
});

/**
 * Windows 上杀毒软件/搜索索引会短时间占住文件句柄，rename 抛 EPERM。
 * 这条用例锁的是「重试确实发生」而不是「代码里有个循环」—— 曾经的 bug 就是
 * 循环写了但把 EPERM 当致命错误直接抛出。
 */
describe('mdFile rename 重试', () => {
  beforeEach(() => {
    renameMock.mockReset();
  });

  it('rename 前两次 EPERM 后成功，写入成功且共调用 3 次', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'meow-test-retry-'));
    const file = path.join(dir, 'busy.md');
    const busy = () => Object.assign(new Error('busy'), { code: 'EPERM' });

    renameMock
      .mockRejectedValueOnce(busy())
      .mockRejectedValueOnce(busy())
      .mockImplementationOnce(async (from: string, to: string) => {
        const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
        await actual.rename(from, to);
      });

    await writeMd(file, { schema: 1, title: '重试成功' }, '正文');

    expect(renameMock).toHaveBeenCalledTimes(3);
    const parsed = await readMd(file);
    expect(parsed.data.title).toBe('重试成功');
    expect(parsed.body).toBe('正文');
    const raw = await readFile(file, 'utf8');
    expect(raw).not.toContain('.tmp');
  });

  it('非可重试错误直接抛出，不吞', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'meow-test-retry-'));
    const file = path.join(dir, 'broken.md');
    renameMock.mockRejectedValueOnce(Object.assign(new Error('no space'), { code: 'ENOSPC' }));

    await expect(writeMd(file, { schema: 1 }, 'x')).rejects.toThrow('no space');
    expect(renameMock).toHaveBeenCalledTimes(1);
  });
});
