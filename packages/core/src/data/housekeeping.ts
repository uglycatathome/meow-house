import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { ym } from '../lib/ids.js';
import { walkMdFiles } from '../lib/walk.js';
import type { HousePaths } from '../paths.js';
import type { DataRecord } from '../types.js';
import type { Indexer } from './indexer.js';
import { parseRecord } from './records.js';

export interface HousekeepingOptions {
  paths: HousePaths;
  indexer: Indexer;
  /** 注入 now 便于单测把时间往后推。 */
  now?: Date;
}

export interface HousekeepingResult {
  removed: number;
  archived: number;
}

const DAY_MS = 24 * 3600 * 1000;
const INBOX_MAX_AGE_MS = 7 * DAY_MS;
const CHANNELS_MAX_AGE_MS = 90 * DAY_MS;
/**
 * 抓取留痕（news-raw）一天一条、每条几万字，只为复盘，不必跟普通频道一样留 90 天：
 * 90 天会攒到 5MB 以上，而列表接口每次都要把整个 zone 读盘解析一遍
 * （控制台列表、门面只读接口都会调），小机器经不起反复解析。
 */
const RAW_MAX_AGE_MS = 30 * DAY_MS;
const RAW_CHANNELS = new Set(['news-raw']);

/**
 * 日常清理：inbox 超 7 天直接删（未加工的素材没有保留价值），
 * channels 超期移进 archive（保留但不再参与列表），最后重建索引与去重清单。
 *
 * 删除用 rm 是安全的：这里的对象是「本内核自己写的中间产物」，
 * 不在用户数据目录里，也不做批量清理 —— 只按 created_at 逐条判断。
 */
export async function runHousekeeping(opts: HousekeepingOptions): Promise<HousekeepingResult> {
  const now = opts.now ?? new Date();
  const result: HousekeepingResult = { removed: 0, archived: 0 };

  for (const file of await walkMdFiles(path.join(opts.paths.data, 'inbox'))) {
    const record = await readRecord(file);
    if (!record || !isOlderThan(record.created_at, now, INBOX_MAX_AGE_MS)) continue;
    await rm(file, { force: true });
    result.removed += 1;
  }

  for (const file of await walkMdFiles(path.join(opts.paths.data, 'channels'))) {
    const record = await readRecord(file);
    if (!record || record.retention === 'forever') continue;
    const maxAge = RAW_CHANNELS.has(record.channel) ? RAW_MAX_AGE_MS : CHANNELS_MAX_AGE_MS;
    if (!isOlderThan(record.created_at, now, maxAge)) continue;
    const created = new Date(record.created_at);
    const targetDir = path.join(
      opts.paths.data,
      'archive',
      ym(created),
      record.agent,
      record.channel,
    );
    await mkdir(targetDir, { recursive: true });
    await rename(file, path.join(targetDir, path.basename(file)));
    result.archived += 1;
  }

  await opts.indexer.rebuild(now);
  return result;
}

function isOlderThan(createdAt: string, now: Date, maxAgeMs: number): boolean {
  const created = new Date(createdAt).getTime();
  if (Number.isNaN(created)) return false;
  return now.getTime() - created > maxAgeMs;
}

async function readRecord(file: string): Promise<DataRecord | null> {
  try {
    return parseRecord(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}
