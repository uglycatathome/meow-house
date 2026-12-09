import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ChannelConfig } from '../config/schemas.js';
import { writeMd } from '../lib/mdFile.js';
import { walkMdFiles } from '../lib/walk.js';
import type { HousePaths } from '../paths.js';
import type { DataRecord } from '../types.js';
import { DedupeIndex } from './dedupe.js';
import { parseRecord } from './records.js';

/** 索引只关心「哪个频道、放在哪个区」，不需要整份频道配置。 */
export type IndexChannel = Pick<ChannelConfig, 'id' | 'title' | 'zone'>;

export interface IndexerOptions {
  paths: HousePaths;
  dedupe: DedupeIndex;
  channels: IndexChannel[];
}

/** 去重窗口 30 天：与 housekeeping 的清理节奏对齐，窗口外的重复内容允许再进。 */
const DEDUPE_WINDOW_MS = 30 * 24 * 3600 * 1000;
/** 每个频道最多列 20 行，索引是给人看的，不是全量清单。 */
const MAX_LINES_PER_CHANNEL = 20;

/**
 * 重建 `data/index/channels.md`，并顺手把去重清单裁剪到窗口内。
 *
 * 关键点：**只补入索引里还没有的 dedupe_key，且不覆盖已有条目的时间**。
 * 否则每次重建都会把老条目刷成"刚刚"，去重窗口被无限拉长，
 * 三个月前的新闻再出现时会被误判为重复。
 */
export class Indexer {
  constructor(private readonly opts: IndexerOptions) {}

  setChannels(channels: IndexChannel[]): void {
    this.opts.channels = channels;
  }

  async rebuild(now = new Date()): Promise<void> {
    const lines: string[] = ['# 频道索引', ''];
    const existing = new Map<string, [string, string, string]>();
    for (const [key, id, at] of this.opts.dedupe.entries()) {
      existing.set(key, [key, id, at]);
    }
    const cutoff = now.getTime() - DEDUPE_WINDOW_MS;

    for (const channel of this.opts.channels) {
      lines.push(`## ${channel.title}（${channel.id}）`);
      const records = await this.readZone(
        path.join(this.opts.paths.data, channel.zone, channel.id),
      );
      records.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));

      if (records.length === 0) {
        lines.push('- （空）');
      } else {
        for (const record of records.slice(0, MAX_LINES_PER_CHANNEL)) {
          const firstLine = (record.body.split(/\r?\n/)[0] ?? '').trim();
          lines.push(`- ${record.created_at} \`${record.id}\` ${firstLine}`);
        }
      }

      for (const record of records) {
        if (!record.dedupe_key || existing.has(record.dedupe_key)) continue;
        existing.set(record.dedupe_key, [record.dedupe_key, record.id, record.created_at]);
      }

      lines.push('');
    }

    const dedupeEntries = [...existing.values()].filter(
      ([, , at]) => at === '' || Date.parse(at) >= cutoff,
    );

    await writeMd(path.join(this.opts.paths.data, 'index', 'channels.md'), { schema: 1 }, lines.join('\n'));
    await this.opts.dedupe.replaceAll(dedupeEntries);
  }

  private async readZone(dir: string): Promise<DataRecord[]> {
    const records: DataRecord[] = [];
    for (const file of await walkMdFiles(dir)) {
      try {
        records.push(parseRecord(await readFile(file, 'utf8')));
      } catch {
        // 跳过损坏文件，避免一个坏文件拖垮索引
      }
    }
    return records;
  }
}
