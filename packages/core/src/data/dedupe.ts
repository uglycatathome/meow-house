import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

interface DedupeEntry {
  id: string;
  at: string;
}

/**
 * 去重清单：`data/index/dedupe.md`，一行一条 `key|recordId|createdAt`。
 *
 * 这是个**追加写**的行式文件，不是 markdown —— 用 `.md` 扩展名是老仓的历史选择，
 * 别改：改了老数据就读不到，重复内容会重新入库（日报里同一条新闻出现两遍）。
 *
 * 没有时间字段的两段格式（`key|id`）是老版本写的，必须继续兼容；
 * 加载时按 `at: ''` 处理，`pruneBefore` 会保留它们（无从判断年龄，宁可留）。
 */
export class DedupeIndex {
  private readonly keys = new Map<string, DedupeEntry>();

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    this.keys.clear();
    let raw = '';
    try {
      raw = await readFile(this.file, 'utf8');
    } catch {
      return;
    }
    for (const line of raw.split('\n')) {
      const parts = line.split('|');
      if (parts.length < 2) continue;
      const key = (parts[0] ?? '').trim();
      const id = (parts[1] ?? '').trim();
      const at = (parts[2] ?? '').trim();
      if (key && id) this.keys.set(key, { id, at });
    }
  }

  has(key: string): boolean {
    return this.keys.has(key);
  }

  async add(key: string, id: string, at = new Date().toISOString()): Promise<void> {
    if (this.keys.has(key)) return;
    this.keys.set(key, { id, at });
    await mkdir(path.dirname(this.file), { recursive: true });
    const previous = await this.readRaw();
    await writeFile(this.file, `${previous}${key}|${id}|${at}\n`, 'utf8');
  }

  entries(): Array<[string, string, string]> {
    return [...this.keys.entries()].map(([key, entry]) => [key, entry.id, entry.at]);
  }

  /** 索引重建时整体替换：内存与文件一起换，避免两者不一致。 */
  async replaceAll(entries: Array<[string, string, string?]>): Promise<void> {
    this.keys.clear();
    for (const [key, id, at] of entries) this.keys.set(key, { id, at: at ?? '' });
    await mkdir(path.dirname(this.file), { recursive: true });
    const body = entries.map(([key, id, at]) => `${key}|${id}|${at ?? ''}`).join('\n');
    await writeFile(this.file, entries.length > 0 ? `${body}\n` : '', 'utf8');
  }

  /** 删除早于 cutoff 的条目并重写；没有时间的旧条目保留。返回删除条数。 */
  async pruneBefore(cutoffIso: string): Promise<number> {
    const cutoff = Date.parse(cutoffIso);
    let removed = 0;
    for (const [key, entry] of this.keys) {
      if (entry.at === '') continue;
      const at = Date.parse(entry.at);
      if (!Number.isNaN(at) && at < cutoff) {
        this.keys.delete(key);
        removed += 1;
      }
    }
    if (removed === 0) return 0;

    await mkdir(path.dirname(this.file), { recursive: true });
    const body = this.entries()
      .map(([key, id, at]) => `${key}|${id}|${at}`)
      .join('\n');
    await writeFile(this.file, body.length > 0 ? `${body}\n` : '', 'utf8');
    return removed;
  }

  private async readRaw(): Promise<string> {
    try {
      const raw = await readFile(this.file, 'utf8');
      // 上一行没换行时补一个，避免两条记录粘在同一行
      return raw.length > 0 && !raw.endsWith('\n') ? `${raw}\n` : raw;
    } catch {
      return '';
    }
  }
}
