import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ctx } from '@meow-house/sdk';
import { weekdayAt, weeklyDispatchId } from './schedule.js';

/**
 * 投资周报入队。
 *
 * 投资猫只负责把周报写进 invest-weekly 频道，从来没有进过投递队列——
 * 所以订阅里勾了「投资周报」也永远收不到。这个技能补的就是这一段：
 * 取最新一期周报，为每个订了周报的人在信箱里排一封；送达时刻由 site.md 的
 * delivery.weekly 决定，与调度器的动态 cron 同源。
 *
 * 幂等键以「送达的那个周六」为准：同一周里周日补跑、周五又生成一版，
 * 都只会得到同一个 id，不会在周六重复发两封；后到的内容会覆盖先排进队列的那份。
 */

const WEEKLY_PRODUCT = 'invest-weekly';
/** publish_weekly_report 每个工作日重写这份正文，比频道记录更新（记录要等温度与周频对齐才发）。
 *  用 md 版：摘要句和段落标题在微信里会按 Markdown 标题放大（2026-11-24 用户要求）。 */
const REPORT_TEXT = 'research/invest-cat/output/public/weekly_report.md';
const MAX_REPORT_AGE_DAYS = 10;

/** action 子进程的 cwd 是 agents/<id>，向上找到含 package.json 的仓库根。 */
async function repoRoot(): Promise<string> {
  let dir = process.cwd();
  for (let depth = 0; depth < 6; depth += 1) {
    try {
      await access(path.join(dir, 'package.json'));
      return dir;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return process.cwd();
}

interface ReportFile {
  body: string;
  asOf: string;
  ageDays: number;
  stale: boolean;
}

function firstLineDate(text: string): string {
  const line = text.split('\n').find((item) => item.trim()) ?? '';
  return /(\d{4}-\d{2}-\d{2})/.exec(line)?.[1] ?? '';
}

function ageDaysOf(date: string): number {
  if (!date) return Number.POSITIVE_INFINITY;
  return (Date.now() - Date.parse(`${date}T00:00:00+08:00`)) / 86400000;
}

function ageText(days: number): string {
  return Number.isFinite(days) ? `${days.toFixed(1)} 天` : '无日期';
}

/**
 * 读仓库里最新的周报正文。带日期校验：太旧（>10 天）标记 stale，
 * 由调用方决定是否回退；不会因为「文件旧」就直接拿更旧的频道记录顶上。
 */
async function readReportFile(): Promise<ReportFile | null> {
  try {
    const root = await repoRoot();
    const text = (await readFile(path.resolve(root, REPORT_TEXT), 'utf8')).trim();
    if (!text) return null;
    // 只从第一行取日期，不匹配完整句式：标题措辞改过（`投资猫周报 · 基于 2026-11-20 周线`），
    // 按老句式匹配会拿到空 asOf，10 天过期闸门就静默失效了。
    const asOf = firstLineDate(text);
    const ageDays = ageDaysOf(asOf);
    return { body: text, asOf, ageDays, stale: !asOf || ageDays > MAX_REPORT_AGE_DAYS };
  } catch {
    return null;
  }
}

interface WeeklyRecord {
  id: string;
  created_at: string;
  tags: string[];
  body: string;
}

interface WeeklyEnqueueResult {
  created: number;
  replaced?: number;
  reportDate?: string;
  deliverAt?: string;
  origin?: 'file' | 'channel';
  reason?: string;
}

export default async function run(): Promise<WeeklyEnqueueResult> {
  const params = ctx.params as { channel?: string };
  const channel = params.channel ?? WEEKLY_PRODUCT;
  // 送达时刻从 site.md 读，与 Scheduler 的动态 cron 同源；params.hour 已废弃。
  const { weekday, hour } = await ctx.config.weeklyDelivery();

  const subs = (await ctx.subscriptions()) as Array<{
    username: string;
    deliverer: string;
    target: string;
    channels: string[];
  }>;
  const interested = subs.filter((sub) => sub.channels.includes(WEEKLY_PRODUCT));
  if (interested.length === 0) {
    console.log('周报入队：没有订阅者');
    return { created: 0, reason: 'no-subscribers' };
  }

  // 正文优先用仓库里的 weekly_report.md：它带着位置温度，且每个工作日都会重写；
  // 频道里的 weekly-report 记录要等「温度 as_of === 周频 as_of」才发布，经常滞后。
  const fromFile = await readReportFile();
  let body = '';
  let reportDate = '';
  let origin: 'file' | 'channel' = 'file';

  if (fromFile && !fromFile.stale) {
    body = fromFile.body;
    reportDate = fromFile.asOf;
  } else {
    origin = 'channel';
    const records = (await ctx.readData({ channel, limit: 20 })) as unknown as WeeklyRecord[];
    // 只认 weekly-report 记录；日报/温度记录不是周报，不能拿来当周报发。
    const weeklyRecords = records
      .filter((row) => (row.tags ?? []).includes('weekly-report'))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    if (weeklyRecords.length === 0) {
      console.log('周报入队：文件不可用，频道里也没有 weekly-report 记录');
      return { created: 0, reason: 'no-report' };
    }
    const weekly = weeklyRecords[0]!;
    body = String(weekly.body ?? '').trim();
    reportDate = firstLineDate(body) || String(weekly.created_at).slice(0, 10);
    if (!body) {
      console.log('周报入队：周报正文为空');
      return { created: 0, reason: 'empty-body' };
    }
    // 2026-11-30 事故：文件 11-20 过期后回退到 11-23 的旧记录，结果发了比文件更旧的一版。
    // 频道记录也必须过同一个 10 天闸门；过不了就不入队，等 Actions 刷新。
    const ageDays = ageDaysOf(firstLineDate(body));
    if (ageDays > MAX_REPORT_AGE_DAYS) {
      console.log(
        `周报入队：正文过期（频道记录 ${reportDate}，${ageText(ageDays)}；` +
          `文件 ${fromFile ? `${fromFile.asOf || '无日期'}，${ageText(fromFile.ageDays)}` : '不可用'}），本次不入队`,
      );
      return { created: 0, reason: 'stale-report' };
    }
  }
  if (!body) {
    console.log('周报入队：周报正文为空');
    return { created: 0, reason: 'empty-body' };
  }

  const deliverAt = weekdayAt(weekday, hour);
  const title = body.split('\n').find((line) => line.trim())?.replace(/^#+\s*/, '').trim() ?? '投资周报';
  // 正文第一行本来就是标题，再拼一个 # 会重复（2026-11-24 那条微信标题就写了两遍）。
  // md 版的第一行带 "# "，纯文本版没有，两种都要能剥掉。
  const lines = body.split('\n');
  if (lines[0]?.replace(/^#+\s*/, '').trim() === title) {
    body = lines.slice(1).join('\n').trimStart();
  }
  const markdown = `# ${title}\n\n${body}`;

  let created = 0;
  let replaced = 0;
  for (const sub of interested) {
    // 用 enqueueOrReplace：周一排进队列的是上一期，周五出了新一版要能覆盖，
    // 否则周六发的还是上周那份（幂等键按周六算，内容却停在入队那天）。
    const result = await ctx.outbox.enqueueOrReplace({
      id: weeklyDispatchId(deliverAt, sub.username),
      username: sub.username,
      deliverer: sub.deliverer,
      target: sub.target,
      channels: [WEEKLY_PRODUCT],
      itemCount: 1,
      markdown,
      deliverAt,
    });
    if (result.created) created += 1;
    else if (result.replaced) replaced += 1;
  }

  console.log(
    `周报入队：新增 ${created} 份、更新 ${replaced} 份` +
    `（正文来自${origin === 'file' ? ' weekly_report.md' : '频道记录'}，${reportDate}），计划 ${deliverAt} 送达`,
  );
  return { created, replaced, reportDate: origin === 'file' ? reportDate : '', deliverAt, origin };
}
