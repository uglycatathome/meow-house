import { describe, expect, it } from 'vitest';
import { hhmmss, newRecordId, slugify, toIsoString, ym, ymd } from '../../../packages/core/src/lib/ids.ts';

describe('ids', () => {
  it('日期格式按本地时区补零', () => {
    const d = new Date(2026, 0, 5, 8, 9, 3);
    expect(ymd(d)).toBe('2026-01-05');
    expect(ym(d)).toBe('2026-01');
    expect(hhmmss(d)).toBe('080903');
  });

  it('记录 id 形如 yyyymmdd-hhmmss-xxxx', () => {
    expect(newRecordId(new Date(2026, 0, 5, 8, 9, 3))).toMatch(/^20260105-080903-[0-9a-f]{4}$/);
  });

  it('slug 保留中文，把空格与符号压成连字符，长度截断', () => {
    expect(slugify('今日 要闻：AI / 芯片', 'fallback')).toBe('今日-要闻-ai-芯片');
    expect(slugify('   ', 'fallback')).toBe('fallback');
    expect(slugify('a'.repeat(100), 'x')).toHaveLength(40);
  });

  it('toIsoString 把 Date 转字符串，非法值给空串', () => {
    expect(toIsoString(new Date('2026-01-01T00:00:00.000Z'))).toBe('2026-01-01T00:00:00.000Z');
    expect(toIsoString('2026-01-01')).toBe('2026-01-01');
    expect(toIsoString(42)).toBe('');
  });
});
