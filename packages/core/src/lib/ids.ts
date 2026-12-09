import { randomBytes } from 'node:crypto';

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** 20260101 形式，用于记录 id 前缀。注意：按本地时区取，和文件名里的日期一致。 */
export function compactDate(d: Date): string {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

/** 2026-01-01 形式，用于记录所在的日期目录。 */
export function ymd(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 2026-01 形式，用于 outbox/sent/archive 的月份目录。 */
export function ym(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

/** 080000 形式，用于文件名前缀。 */
export function hhmmss(d: Date): string {
  return `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function shortId(now: Date): string {
  return `${compactDate(now)}-${hhmmss(now)}-${randomBytes(2).toString('hex')}`;
}

/**
 * 记录 id：`20260101-080000-a1b2`。
 *
 * 只保证「同一秒内碰撞概率极低」，不保证全局唯一 —— 老仓也是这样，且 id 只用于
 * 文件名与人眼辨认，去重靠 `dedupe_key`。
 */
export function newRecordId(now = new Date()): string {
  return shortId(now);
}

export function newRunId(now = new Date()): string {
  return shortId(now);
}

/**
 * 生成文件名 slug：保留中文，其余非字母数字压成 `-`，最多 40 字符。
 * 中文标题直接进文件名（老仓 data/ 里就有），别改成拼音或 hash，否则既有数据对不上。
 */
export function slugify(input: string, fallback: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || fallback;
}

/** 把 YAML 里可能被解析成 Date 的字段统一成字符串；其他类型原样返回空串。 */
export function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return '';
}
