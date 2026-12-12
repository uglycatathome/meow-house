import path from 'node:path';
import matter from 'gray-matter';
import { z } from 'zod';
import { parseMd } from '../lib/mdFile.js';
import { hhmmss, slugify, toIsoString, ym, ymd } from '../lib/ids.js';
import type { DataRecord, RecordPriority, RecordStatus, Retention, Zone } from '../types.js';

/**
 * 记录的解析、序列化与落盘路径。
 *
 * 格式就是老仓的 schema 1，字段一个不改：新内核读老 `data/`、老内核读新写出的记录，
 * 两个方向都要成立。因此这里**不做字段改名、不做默认值补齐以外任何加工**。
 */

const deliverySchema = z.object({
  deliverer: z.string().min(1),
  // 允许为空：`requiresTarget: false` 的投递器插件自带收件人。
  // 这里若写 min(1)，投递成功写回的记录会在下次读取时解析失败——错在历史里最难查。
  target: z.string(),
  status: z.enum(['sent', 'failed']),
  at: z.string().min(1),
  error: z.string().nullable().optional(),
});

export const recordFrontMatterSchema = z.object({
  schema: z.literal(1),
  id: z.string().min(1),
  zone: z.enum(['inbox', 'channels', 'outbox', 'sent', 'archive']),
  channel: z.string().min(1),
  agent: z.string().min(1),
  created_at: z.string().min(1),
  status: z.enum(['raw', 'ready', 'pending', 'sending', 'sent', 'failed']),
  retention: z.enum(['short', 'normal', 'forever']).default('normal'),
  priority: z.enum(['urgent', 'normal', 'digest']).optional(),
  deliver_at: z.string().nullable().optional(),
  dedupe_key: z.string().nullable().optional(),
  source_url: z.string().nullable().optional(),
  tags: z.array(z.string()).default([]),
  supersedes: z.string().nullable().optional(),
  deliveries: z.array(deliverySchema).default([]),
  extra: z.record(z.unknown()).default({}),
});

export interface RecordInput {
  zone: Zone;
  channel: string;
  agent?: string;
  status?: RecordStatus;
  retention?: Retention;
  body: string;
  title?: string;
  tags?: string[];
  dedupe_key?: string | null;
  source_url?: string | null;
  priority?: RecordPriority;
  deliver_at?: string | null;
  supersedes?: string | null;
  extra?: Record<string, unknown>;
}

/** `rawExtra` 是 front matter 里本内核不认识的字段，原样保留，写回时不丢。 */
export type ParsedRecord = DataRecord & { rawExtra: Record<string, unknown> };

export interface RecordPathInfo {
  zone: Zone;
  channel: string;
  agent: string;
  created_at: string;
  id: string;
  title?: string;
  body?: string;
}

function normalizeOptionalDate(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  return toIsoString(value);
}

/** 解析一份记录文件。损坏的文件由调用方 try/catch 跳过，别在这里吞错。 */
export function parseRecord(raw: string): ParsedRecord {
  const parsed = parseMd(raw);
  const data: Record<string, unknown> = { ...parsed.data };
  // YAML 会把未加引号的时间戳解析成 Date，统一回字符串再校验
  data.created_at = toIsoString(data.created_at);
  if (Object.prototype.hasOwnProperty.call(data, 'deliver_at')) {
    data.deliver_at = normalizeOptionalDate(data.deliver_at);
  }

  const record = recordFrontMatterSchema.parse(data);
  const known = new Set(Object.keys(recordFrontMatterSchema.shape));
  const rawExtra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (!known.has(key)) rawExtra[key] = value;
  }

  return {
    ...record,
    body: parsed.body,
    rawExtra,
  };
}

type SerializableRecord = Omit<DataRecord, 'agent' | 'status' | 'retention' | 'tags'> & {
  agent?: string;
  status?: RecordStatus;
  retention?: Retention;
  tags?: string[];
};

export function serializeRecord(rec: DataRecord | SerializableRecord): string {
  const { body, ...rest } = rec as SerializableRecord & { title?: string };
  const front: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rest)) {
    if (value !== undefined) front[key] = value;
  }
  return matter.stringify(body, front);
}

export function firstHeading(body: string): string {
  const line = body
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.startsWith('#'));
  return line ? line.replace(/^#+\s*/, '') : '';
}

/**
 * 记录所在目录。`dataRoot` = `HousePaths.data`。
 *
 * 形状（与老仓 data/ 一致，也是「老数据直接可读」的关键）：
 * ```
 * data/inbox/<channel>/<yyyy-mm-dd>/
 * data/channels/<channel>/<yyyy-mm-dd>/
 * data/outbox/<yyyy-mm-dd>/
 * data/sent/<yyyy-mm>/
 * data/archive/<yyyy-mm>/<agent>/<channel>/
 * ```
 */
export function recordDir(dataRoot: string, rec: RecordPathInfo): string {
  const d = new Date(rec.created_at);
  switch (rec.zone) {
    case 'inbox':
    case 'channels':
      return path.join(dataRoot, rec.zone, rec.channel, ymd(d));
    case 'outbox':
      return path.join(dataRoot, 'outbox', ymd(d));
    case 'sent':
      return path.join(dataRoot, 'sent', ym(d));
    case 'archive':
      return path.join(dataRoot, 'archive', ym(d), rec.agent, rec.channel);
  }
}

/** 文件名：inbox/channels 用「时分秒-slug」，其余区域用记录 id。 */
export function recordFilePath(dataRoot: string, rec: RecordPathInfo): string {
  const dir = recordDir(dataRoot, rec);
  if (rec.zone === 'inbox' || rec.zone === 'channels') {
    const d = new Date(rec.created_at);
    const slug = slugify(rec.title ?? firstHeading(rec.body ?? ''), rec.id);
    return path.join(dir, `${hhmmss(d)}-${slug}.md`);
  }
  return path.join(dir, `${rec.id}.md`);
}
