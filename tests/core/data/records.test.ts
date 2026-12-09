import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  firstHeading,
  parseRecord,
  recordFilePath,
  serializeRecord,
  type RecordInput,
} from '../../../packages/core/src/data/records.ts';
import { hhmmss, ymd } from '../../../packages/core/src/lib/ids.ts';

const input: RecordInput = {
  zone: 'channels',
  channel: 'daily-digest',
  agent: 'news-editor',
  status: 'ready',
  retention: 'normal',
  tags: ['AI'],
  body: '## 标题\n内容',
  title: '今日要闻',
};

describe('records', () => {
  it('序列化后可解析，日期保持原字符串', () => {
    const rec = {
      schema: 1 as const,
      id: '20261113-090412-ab12',
      ...input,
      created_at: '2026-11-13T09:04:12+08:00',
      deliveries: [],
      extra: { note: '保留字段' },
      title: undefined,
    };
    const raw = serializeRecord(rec);
    const parsed = parseRecord(raw);
    expect(parsed.id).toBe(rec.id);
    expect(parsed.created_at).toBe('2026-11-13T09:04:12+08:00');
    expect(parsed.extra.note).toBe('保留字段');
    expect(parsed.body).toBe('## 标题\n内容');
  });

  it('路径按区域与领域规则生成（含日期子目录）', () => {
    const created = '2026-11-13T09:04:12+08:00';
    const d = new Date(created);
    const base = {
      zone: 'inbox' as const,
      channel: 'news-feed',
      agent: 'news-editor',
      created_at: created,
      id: '20261113-090412-ab12',
      body: '## 标题',
      title: '今日要闻',
    };
    expect(recordFilePath('/root', base)).toBe(
      path.join('/root', 'inbox', 'news-feed', ymd(d), `${hhmmss(d)}-今日要闻.md`),
    );
  });

  it('其余区域用记录 id 命名，路径形状与老仓一致', () => {
    const created = '2026-11-13T09:04:12+08:00';
    const common = { channel: 'daily-digest', agent: 'postcat', created_at: created, id: '20261113-090412-ab12' };
    expect(recordFilePath('/root', { ...common, zone: 'outbox' })).toBe(
      path.join('/root', 'outbox', '2026-11-13', '20261113-090412-ab12.md'),
    );
    expect(recordFilePath('/root', { ...common, zone: 'sent' })).toBe(
      path.join('/root', 'sent', '2026-11', '20261113-090412-ab12.md'),
    );
    expect(recordFilePath('/root', { ...common, zone: 'archive' })).toBe(
      path.join('/root', 'archive', '2026-11', 'postcat', 'daily-digest', '20261113-090412-ab12.md'),
    );
  });

  it('未知字段被原样保留', () => {
    const raw = [
      '---',
      'schema: 1',
      'id: 20261113-090412-ab12',
      'zone: channels',
      'channel: daily-digest',
      'agent: news-editor',
      'created_at: 2026-11-13T09:04:12+08:00',
      'status: ready',
      'retention: normal',
      'tags: []',
      'deliveries: []',
      'extra: {}',
      'custom_field: keep-me',
      '---',
      '正文',
    ].join('\n');
    expect(parseRecord(raw).rawExtra.custom_field).toBe('keep-me');
  });

  it('裸时间戳被规范成 ISO 字符串，deliver_at 的 null 保留', () => {
    const raw = [
      '---',
      'schema: 1',
      'id: 20261113-090412-ab12',
      'zone: channels',
      'channel: daily-digest',
      'agent: news-editor',
      'created_at: 2026-11-13T09:04:12.000Z',
      'status: ready',
      'retention: normal',
      'deliver_at: null',
      'tags: []',
      'deliveries: []',
      'extra: {}',
      '---',
    ].join('\n');
    const parsed = parseRecord(raw);
    expect(parsed.created_at).toBe('2026-11-13T09:04:12.000Z');
    expect(parsed.deliver_at).toBeNull();
    expect(parsed.retention).toBe('normal');
  });

  it('缺字段的记录直接抛错，不静默补默认值', () => {
    const raw = ['---', 'schema: 1', 'id: x', '---', '正文'].join('\n');
    expect(() => parseRecord(raw)).toThrow();
  });

  it('firstHeading 取第一个标题行', () => {
    expect(firstHeading('前言\n## 标题一\n正文')).toBe('标题一');
    expect(firstHeading('没有标题')).toBe('');
  });
});
