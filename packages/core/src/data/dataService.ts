import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { newRecordId, toIsoString } from '../lib/ids.js';
import { writeMd } from '../lib/mdFile.js';
import { walkMdFiles } from '../lib/walk.js';
import type { HousePaths } from '../paths.js';
import type { DataErrorCode, DataRecord, Zone } from '../types.js';
import { DedupeIndex } from './dedupe.js';
import { parseRecord, recordFilePath, type RecordInput } from './records.js';

/**
 * 一个插件（或猫）在本次运行里声明的读写范围。
 * P1 先按「精确频道名 + `*` 通配」判断；P3 会把这里换成 manifest 的
 * `data:read:news-*` 能力串，届时只改这一个类型的使用处，不动存储层。
 */
export interface IoPermission {
  read: string[];
  write: string[];
}

export class DataError extends Error {
  constructor(
    public readonly code: DataErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DataError';
  }
}

export interface DataServiceOptions {
  paths: HousePaths;
  dedupe: DedupeIndex;
}

/** 频道名直接进路径，必须先卡住 `../` 之类的东西。 */
const CHANNEL_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

const ZONES: Zone[] = ['inbox', 'channels', 'outbox', 'sent', 'archive'];

/**
 * 记录的读写门面。所有落盘都经过这里，因此权限与去重只需要在一个地方校验。
 *
 * 刻意不提供「删除」：删除属于清理（housekeeping）与变更审计的职责，
 * 给插件一个 delete 会绕开审计。要下线一条记录就写一条 supersedes 记录。
 */
export class DataService {
  private readonly dataRoot: string;
  private readonly dedupe: DedupeIndex;

  constructor(opts: DataServiceOptions) {
    this.dataRoot = opts.paths.data;
    this.dedupe = opts.dedupe;
  }

  async write(ctx: { agentId: string; io: IoPermission }, input: RecordInput): Promise<DataRecord> {
    if (input.zone !== 'inbox' && input.zone !== 'channels') {
      throw new DataError('forbidden', 'MVP 阶段 agent 只能写入 inbox 或 channels');
    }

    if (!CHANNEL_PATTERN.test(input.channel)) {
      throw new DataError('invalid', `非法频道名: ${input.channel}`);
    }

    if (!ctx.io.write.includes(input.channel) && !ctx.io.write.includes('*')) {
      throw new DataError('forbidden', `agent ${ctx.agentId} 无权写入频道 ${input.channel}`);
    }

    if (input.dedupe_key && this.dedupe.has(input.dedupe_key)) {
      throw new DataError('duplicate', `重复内容: ${input.dedupe_key}`);
    }

    const now = new Date();
    const record: DataRecord = {
      schema: 1,
      id: newRecordId(now),
      zone: input.zone,
      channel: input.channel,
      agent: ctx.agentId,
      created_at: toIsoString(now),
      status: input.status ?? 'ready',
      retention: input.retention ?? 'normal',
      priority: input.priority,
      deliver_at: input.deliver_at ?? null,
      dedupe_key: input.dedupe_key ?? null,
      source_url: input.source_url ?? null,
      tags: input.tags ?? [],
      supersedes: input.supersedes ?? null,
      deliveries: [],
      extra: input.extra ?? {},
      body: input.body,
    };

    const file = recordFilePath(this.dataRoot, {
      ...record,
      // title 只影响文件名，不进 front matter（老仓也是这样，别加字段）
      title: input.title,
    });
    await writeMd(file, frontMatterOf(record), record.body);
    if (record.dedupe_key) await this.dedupe.add(record.dedupe_key, record.id, record.created_at);
    return record;
  }

  /** 列出某区域的记录，按 created_at 倒序。坏文件跳过，不让一个文件拖垮列表。 */
  async list(filter: { zone: Zone; channel?: string; limit?: number }): Promise<DataRecord[]> {
    const files = await walkMdFiles(path.join(this.dataRoot, filter.zone));
    const records: DataRecord[] = [];
    for (const file of files) {
      try {
        records.push(parseRecord(await readFile(file, 'utf8')));
      } catch {
        // 跳过损坏文件
      }
    }
    records.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    const filtered = filter.channel
      ? records.filter((record) => record.channel === filter.channel)
      : records;
    return filtered.slice(0, filter.limit ?? 50);
  }

  /**
   * 按 id 找记录：先按文件名命中（正常路径是 O(区域数)），没命中再逐文件解析。
   * 全区域扫描很贵，所以只在文件名不包含完整 id 时才走慢路径。
   */
  async getById(id: string): Promise<DataRecord | null> {
    for (const zone of ZONES) {
      const files = await walkMdFiles(path.join(this.dataRoot, zone));
      const direct = files.find((file) => path.basename(file).includes(id));
      if (direct) {
        try {
          return parseRecord(await readFile(direct, 'utf8'));
        } catch {
          // 文件名命中但内容坏了，继续走慢路径
        }
      }
      for (const file of files) {
        try {
          const record = parseRecord(await readFile(file, 'utf8'));
          if (record.id === id) return record;
        } catch {
          // 跳过损坏文件
        }
      }
    }
    return null;
  }
}

function frontMatterOf(record: DataRecord): Record<string, unknown> {
  const front: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key !== 'body' && value !== undefined) front[key] = value;
  }
  return front;
}
