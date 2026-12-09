import { readFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseMd, readMd, writeMd } from '../../../packages/core/src/lib/mdFile.ts';

/**
 * front matter 是「老数据能不能读」的唯一入口，所以这个文件的用例不是走过场：
 * 覆盖真实 data/ 里出现过的写法（折叠标量、裸时间戳、null、未知字段）。
 */
describe('mdFile / front matter 解析', () => {
  it('解析标准 front matter，正文去掉首尾空白', () => {
    const raw = ['---', 'schema: 1', 'kind: demo', 'title: 第一版', '---', '', '## 标题', '', '正文  '].join('\n');
    const doc = parseMd(raw);
    expect(doc.data.schema).toBe(1);
    expect(doc.data.kind).toBe('demo');
    expect(doc.body).toBe('## 标题\n\n正文');
  });

  it('没有 front matter 时 data 为空对象，整段算正文', () => {
    const doc = parseMd('just text');
    expect(doc.data).toEqual({});
    expect(doc.body).toBe('just text');
  });

  it('空文件不抛错', () => {
    const doc = parseMd('');
    expect(doc.data).toEqual({});
    expect(doc.body).toBe('');
  });

  it('折叠标量 >- 解析成单行（老记录里的长 URL 就是这种写法）', () => {
    const raw = [
      '---',
      'source_url: >-',
      '  https://example.com/a/very/long/path',
      '---',
      '正文',
    ].join('\n');
    expect(parseMd(raw).data.source_url).toBe('https://example.com/a/very/long/path');
  });

  it('裸时间戳被 YAML 解析成 Date，引号包裹的保持字符串', () => {
    const raw = ['---', 'created_at: 2026-01-01T00:00:00.000Z', "deliver_at: '2026-01-02'", '---', ''].join('\n');
    const { data } = parseMd(raw);
    expect(data.created_at).toBeInstanceOf(Date);
    expect(data.deliver_at).toBe('2026-01-02');
  });

  it('null 与空数组原样保留，不被当成缺失', () => {
    const raw = ['---', 'deliver_at: null', 'tags: []', 'extra: {}', '---', ''].join('\n');
    const { data } = parseMd(raw);
    expect(data).toHaveProperty('deliver_at', null);
    expect(data.tags).toEqual([]);
    expect(data.extra).toEqual({});
  });

  it('嵌套对象与中文值不乱码', () => {
    const raw = ['---', 'meta:', '  zone: 客厅', '  retries: 2', '---', ''].join('\n');
    expect(parseMd(raw).data.meta).toEqual({ zone: '客厅', retries: 2 });
  });
});

describe('mdFile / 读写', () => {
  it('写入后可读回，且保留非本方字段', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'meow-test-md-'));
    const file = path.join(dir, 'a.md');

    await writeMd(file, { schema: 1, kind: 'demo', title: '第一版' }, '正文');
    await writeMd(file, { title: '第二版' }, '正文2');

    const parsed = await readMd(file);
    expect(parsed.data.title).toBe('第二版');
    // 第二次写入没提到 kind，必须保留 —— 否则保存一次配置就把 kind 弄丢
    expect(parsed.data.kind).toBe('demo');
    expect(parsed.body).toBe('正文2');
  });

  it('写入是原子的，不产生 .tmp 残留', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'meow-test-md-'));
    const file = path.join(dir, 'b.md');
    await writeMd(file, { schema: 1 }, 'x');
    const raw = await readFile(file, 'utf8');
    expect(raw.startsWith('---')).toBe(true);
    expect(raw).not.toContain('.tmp');
  });

  it('目录不存在时自动创建', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'meow-test-md-'));
    const file = path.join(dir, 'deep', 'nested', 'c.md');
    await writeMd(file, { schema: 1 }, 'y');
    expect((await readMd(file)).body).toBe('y');
  });
});
