/**
 * 推送标题（通知那条的标题）。
 *
 * 日期一律取**正文第一个一级标题里的日期**，取不到才退回 outbox id 里的日期。
 *
 * 起因：用户收到一条消息，推送标题是 `meow-house 投资周报 2026-11-28`，正文第一行
 * 却是「投资周报 · 2026-11-20」——同一条消息两个日期，看着像发重了。两个日期都不是
 * bug：id 里是**送达日**（周六），正文里是**市场周线锚点**（最近一根完整周线，故意
 * 不等于送达日）。锚点改不了（改了就是拿半根周线当结论），所以只能让标题跟着正文走。
 */

export interface TitleBatch {
  id: string;
  channels: string[];
  markdown: string;
}

export function deliveryTitle(batch: TitleBatch): string {
  const idDate = batch.id.slice(0, 10);
  const bodyDate = headingDate(batch.markdown);
  // 健康提醒的 id 是 `health-2026-11-27-admin`，`slice(0, 10)` 会切出 `health-202`，
  // 所以它的日期只能从正文标题里取。
  if (batch.id.startsWith('health-')) {
    return bodyDate ? `meow-house 健康提醒 ${bodyDate}` : 'meow-house 健康提醒';
  }
  if (batch.channels.includes('invest-weekly')) {
    return `meow-house 投资周报 ${bodyDate ?? idDate}`;
  }
  return `meow-house 日报 ${idDate}`;
}

/** 正文第一个一级标题里的日期（`YYYY-MM-DD`）；没有就返回 null。 */
export function headingDate(markdown: string): string | null {
  const heading = /^#\s+(.+)$/m.exec(markdown)?.[1] ?? '';
  return /\d{4}-\d{2}-\d{2}/.exec(heading)?.[0] ?? null;
}
