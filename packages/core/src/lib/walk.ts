import { readdir } from 'node:fs/promises';
import path from 'node:path';

/**
 * 递归找出目录下的记录文件（`.md`，排除索引文件）。
 *
 * 数据层三个地方（列表、索引重建、清理）都要走一遍目录，抽出来避免三份实现
 * 各自漂移 —— 尤其是「排除 index.md」这条，漏一个地方索引就会被当成记录解析。
 */
export async function walkMdFiles(dir: string): Promise<string[]> {
  let entries: import('node:fs').Dirent[] = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    // 目录不存在 = 该区域还没有数据，不是错误
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkMdFiles(full)));
    } else if (entry.name.endsWith('.md') && entry.name !== 'index.md') {
      files.push(full);
    }
  }
  return files;
}
