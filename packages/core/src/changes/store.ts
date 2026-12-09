import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { newRecordId } from '../lib/ids.js';
import { readMd, writeMd } from '../lib/mdFile.js';
import type { HousePaths } from '../paths.js';
import type { ChangeRecord, ChangeStatus } from './types.js';

export interface ChangeStoreOptions {
  paths: HousePaths;
  now?: () => Date;
}

/**
 * 变更记录落 `data/audit/changes/<id>/`（`change.md` + `before/` + `after/`）。
 *
 * 为什么 before/after 各存一份全文而不是 diff：回滚要能一字不差地写回去，
 * diff 在「文件里本来就有相似段落」时会打错补丁。占用很小，值得。
 */
export class ChangeStore {
  constructor(private readonly opts: ChangeStoreOptions) {}

  newId(): string {
    return newRecordId((this.opts.now ?? (() => new Date()))());
  }

  dir(id: string): string {
    return path.join(this.opts.paths.data, 'audit', 'changes', id);
  }

  file(id: string): string {
    return path.join(this.dir(id), 'change.md');
  }

  afterDir(id: string): string {
    return path.join(this.dir(id), 'after');
  }

  beforeDir(id: string): string {
    return path.join(this.dir(id), 'before');
  }

  async create(record: ChangeRecord): Promise<void> {
    const body = `## 诊断\n${record.reason}\n\n## 修改说明\n由 ${record.actor} 提交，涉及 ${record.files.length} 个文件。\n`;
    await writeMd(this.file(record.id), { ...record }, body);
    await this.appendHistory(record.id, { at: record.created_at, status: 'proposed', by: record.actor });
  }

  async get(id: string): Promise<ChangeRecord | null> {
    try {
      return (await readMd(this.file(id))).data as unknown as ChangeRecord;
    } catch {
      return null;
    }
  }

  /** 保存时**保留原正文**：正文是给人看的原因说明，不该被状态更新冲掉。 */
  async save(record: ChangeRecord): Promise<void> {
    let body = record.reason;
    try {
      body = (await readMd(this.file(record.id))).body;
    } catch {
      body = record.reason;
    }
    await writeMd(this.file(record.id), { ...record }, body);
  }

  async list(): Promise<ChangeRecord[]> {
    let entries: string[] = [];
    try {
      entries = await readdir(path.join(this.opts.paths.data, 'audit', 'changes'));
    } catch {
      return [];
    }
    const records: ChangeRecord[] = [];
    for (const entry of entries) {
      const record = await this.get(entry);
      if (record) records.push(record);
    }
    return records.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  }

  async writeAfter(id: string, relative: string, content: string): Promise<void> {
    await this.writeAt(this.afterDir(id), relative, content);
  }

  async writeBefore(id: string, relative: string, content: string): Promise<void> {
    await this.writeAt(this.beforeDir(id), relative, content);
  }

  async readAfter(id: string, relative: string): Promise<string> {
    return readText(path.join(this.afterDir(id), relative));
  }

  async readBefore(id: string, relative: string): Promise<string> {
    return readText(path.join(this.beforeDir(id), relative));
  }

  /** 状态流水账：一行一条 JSON，只追加不重写，方便出事时按时间顺序回放。 */
  async appendHistory(
    id: string,
    entry: { at: string; status: ChangeStatus; by: string; note?: string | null },
  ): Promise<void> {
    const file = path.join(this.opts.paths.data, 'audit', 'history', `${id}.md`);
    await mkdir(path.dirname(file), { recursive: true });
    await appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8');
  }

  private async writeAt(base: string, relative: string, content: string): Promise<void> {
    const file = path.join(base, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, 'utf8');
  }
}

async function readText(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return '';
  }
}
