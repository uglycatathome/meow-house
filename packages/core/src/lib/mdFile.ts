import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import matter from 'gray-matter';

/**
 * markdown + front matter 的读写。
 *
 * 这是数据格式的唯一出口：记录、配置、索引、去重清单都走这两个函数，所以
 * 「老仓 data/ 能被直接读」这件事只取决于本文件的行为，别在别处自己 parse。
 */

/** Windows 上杀毒/索引器会短暂占用文件句柄，rename 需要重试。 */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

async function renameWithRetry(tmp: string, file: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rename(tmp, file);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !RENAME_RETRY_CODES.has(code)) {
        throw error;
      }
      if (attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
  }
  throw lastError;
}

export interface MdDocument {
  data: Record<string, unknown>;
  body: string;
  raw: string;
}

/**
 * 纯字符串解析，不碰文件系统 —— 单测与「校验一段外部内容」都用它。
 *
 * 没有 front matter 时返回空 data（gray-matter 的行为），调用方据此判断「未配置」。
 */
export function parseMd(raw: string): MdDocument {
  const parsed = matter(raw);
  return {
    data: parsed.data as Record<string, unknown>,
    body: parsed.content.trim(),
    raw,
  };
}

export async function readMd(file: string): Promise<MdDocument> {
  return parseMd(await readFile(file, 'utf8'));
}

/**
 * 写入 md：**合并**已有 front matter，保留本方不认识的字段。
 *
 * 合并而不是覆盖，是为了让「内核只改一部分字段」时不吞掉插件/手工写入的元数据。
 * 写入走「临时文件 + rename」，避免进程被杀时留下半个文件。
 */
export async function writeMd(
  file: string,
  data: Record<string, unknown>,
  body = '',
): Promise<void> {
  let previous: Record<string, unknown> = {};
  try {
    previous = (await readMd(file)).data;
  } catch {
    previous = {};
  }

  const merged = { ...previous, ...data };
  const content = matter.stringify(body, merged);
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });

  const tmp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    await writeFile(tmp, content, 'utf8');
    await renameWithRetry(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}
