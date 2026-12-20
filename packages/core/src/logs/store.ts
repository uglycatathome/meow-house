import { appendFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { HousePaths } from '../paths.js';

/**
 * 按天切的日志存储：`data/logs/<yyyy-mm-dd>.jsonl` + 同日一份 `.md` 摘要。
 *
 * 为什么是文件而不是数据库：这是「人要看的东西」——出问题时能直接 `tail`、
 * 能 grep、能跟用户贴过来的截图对上号。jsonl 保证一行一个事件，坏行只坏一行。
 *
 * 摘要（`summary()`）不只是给人读的：健康提醒只看它的「需要关注」一节，
 * 所以那一节的门槛就是「微信会不会响」。下面每个阈值都带着踩坑记录，别随手调。
 */

export type LogLevel = 'info' | 'warn' | 'error';

/**
 * 「需要关注」的吵醒门槛。
 * - 单条 error、单次兜底补跑都算抖动，只写进摘要正文，不叫人；
 * - 越权拒绝、投递失败、重载失败、某只猫当日失败 ≥3 次不设门槛——那几样是真出事。
 */
export const ATTENTION_ERROR_MIN = 2;
export const ATTENTION_NUDGE_MIN = 2;
/** 某只猫「没补齐的班次」达到这个数才提醒。计数会扣掉重试，见 render()。 */
export const ATTENTION_RUN_FAIL_MIN = 3;
/** 失效 token 调用达到这个数才值得看一眼（单次几乎都是部署后被杀的残留子进程）。 */
export const ATTENTION_STALE_TOKEN_MIN = 5;

/**
 * 事件时间按北京时间显示。`entry.ts` 是 UTC 的 ISO 串，早先直接 `slice(11, 19)`
 * 取钟点，整份报告差 8 小时，读的人会把「上午 09:37 的失败」当成「凌晨 01:37」。
 */
const CLOCK = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function clockOf(ts: string): string {
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? String(ts).slice(11, 19) : CLOCK.format(new Date(ms));
}

/**
 * 事件行后面的说明文。
 *
 * 早先统一取 `error ?? message ?? status`，取不到就留一个空尾巴，报告里出现过
 * 「08:11:42 health.report：」这种半句话，读的人以为日志坏了。这里按类型给一句
 * 能读懂的话，实在没有就不留冒号。
 */
function describeEvent(entry: LogEntry): string {
  const data = entry.data ?? {};
  const error = shortText(data.error, 160);
  const minutes = (ms: unknown) => Math.max(1, Math.round(Number(ms ?? 0) / 60000));
  switch (entry.type) {
    case 'delivery.finished':
      return String(data.status ?? '') === 'sent' ? '已发送' : error;
    case 'delivery.retry':
      return `${error || '发送失败'}（第 ${Number(data.attempt ?? 0)}/${Number(data.max_attempts ?? 0)} 次，稍后重试）`;
    case 'delivery.deferred':
      return `${error || '渠道临时不可用'}（顺延，不烧重试次数）`;
    case 'delivery.nudge':
      return error
        ? `兜底补跑失败：${error}`
        : `兜底补跑：积压 ${Number(data.pending ?? 0)} 封，最久超时 ${minutes(data.overdue_ms)} 分钟（${String(data.reason ?? 'interval')}）`;
    case 'health.report': {
      const issues = Array.isArray(data.issues) ? data.issues : [];
      const recipients = Array.isArray(data.recipients) ? data.recipients : [];
      return `已生成（${issues.length} 项 → ${recipients.length > 0 ? recipients.join('、') : '无人订阅'}）`;
    }
    case 'health.exists':
      return '队列里已有当天那份，跳过';
    case 'system.startup': {
      const errors = Array.isArray(data.errors) ? data.errors : [];
      const base = `agents ${Number(data.agents ?? 0)} / actions ${Number(data.actions ?? 0)}`;
      return errors.length > 0 ? `${base}，加载失败 ${errors.length} 项` : base;
    }
    case 'system.reload': {
      const errors = Array.isArray(data.errors) ? data.errors : [];
      return data.ok === false
        ? `失败：${errors.map(String).join('；') || '原因未记录'}`
        : `${String(data.kind ?? 'config')} ok`;
    }
    case 'ai.call':
      return `${String(data.provider ?? '')}/${String(data.model ?? '')} ${Number(data.duration_ms ?? 0)}ms`;
    case 'ai.budget': {
      const spent = Number(data.spent_usd ?? 0).toFixed(4);
      const limit = Number(data.limit_usd ?? 0).toFixed(2);
      return `本月已用 $${spent} / 上限 $${limit}，拒绝调用`;
    }
    default: {
      const fallback = [data.error, data.message, data.status, data.kind, data.target, data.url, data.reason]
        .map((value) => shortText(value, 160))
        .find((value) => value.length > 0);
      return fallback ?? '';
    }
  }
}

/**
 * 兜底补跑（`delivery.nudge`）按「谁到点了」分类，别把所有补跑都当成漏班：
 * - `health-*`：健康提醒在日报发完之后才生成，队列里没有可搭的班次；
 * - `*-r2`：补发版（历史遗物，新内核不再补发）；
 * 只有计划时间已到、邮差班次却没发的补跑才是真漏班。
 */
type NudgeCause = 'health' | 'reissue' | 'missed' | 'failed';

function nudgeCause(entry: LogEntry): NudgeCause {
  if (entry.data?.error) return 'failed';
  const oldest = String(entry.data?.oldest ?? '');
  if (oldest.startsWith('health-')) return 'health';
  if (/-r\d+$/.test(oldest)) return 'reissue';
  return 'missed';
}

/** 异常行：有 agent 就带上，没有就别留一个占位的横杠。 */
function problemLine(entry: LogEntry): string {
  const detail = describeEvent(entry);
  const who = entry.agent ? `${entry.agent} ` : '';
  return `- ${clockOf(entry.ts)} ${who}${entry.type}${detail ? `：${detail}` : ''}`;
}

export interface LogEntry {
  ts: string;
  type: string;
  level: LogLevel;
  agent?: string;
  run_id?: string;
  data: Record<string, unknown>;
}

export interface LogQuery {
  since?: string;
  until?: string;
  type?: string;
  agent?: string;
  level?: LogLevel;
  limit?: number;
}

/** 单只猫在一个时间窗内的运行汇总（3D 小屋的今日概览按它排）。 */
export interface AgentRunStat {
  agent: string;
  runs: number;
  ok: number;
  failed: number;
  durationMs: number;
  tokens: number;
}

export interface LogStats {
  from: string;
  to: string;
  events: number;
  warn: number;
  error: number;
  runs: number;
  failed: number;
  aiErrors: number;
  deliveries: { sent: number; failed: number };
  tokens: { prompt: number; completion: number; total: number };
  agents: AgentRunStat[];
  problems: Array<{ ts: string; agent: string | null; type: string; message: string }>;
}

export interface LogStoreOptions {
  paths: HousePaths;
  retentionDays?: number;
  now?: () => Date;
  onError?: (message: string) => void;
}

const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;
const DAY_MS = 24 * 3600 * 1000;

/** 本地日期（`YYYY-MM-DD`）。日志按本地日切，不是 UTC 日。 */
export function localDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 下一个本地日，跨月由 Date 自己进位。 */
function nextLocalDate(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  if (!year || !month || !day) return date;
  return localDate(new Date(year, month - 1, day + 1));
}

function parseBound(value: string | undefined, endOfDay: boolean, fallback: Date): Date {
  if (!value) return fallback;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [year, month, day] = value.split('-').map(Number);
    return endOfDay
      ? new Date(year!, month! - 1, day!, 23, 59, 59, 999)
      : new Date(year!, month! - 1, day!, 0, 0, 0, 0);
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

function shortText(value: unknown, limit = 200): string {
  const text = typeof value === 'string' ? value : value === undefined ? '' : String(value);
  return text.replace(/\s+/g, ' ').trim().slice(0, limit);
}

export class LogStore {
  private readonly dataRoot: string;
  private readonly retentionDays: number;
  private readonly now: () => Date;
  private readonly onError?: (message: string) => void;
  private queue: Promise<void> = Promise.resolve();
  private lastDay: string | null = null;

  constructor(opts: LogStoreOptions) {
    this.dataRoot = opts.paths.data;
    this.retentionDays = opts.retentionDays ?? DEFAULT_RETENTION_DAYS;
    this.now = opts.now ?? (() => new Date());
    this.onError = opts.onError;
  }

  dir(): string {
    return path.join(this.dataRoot, 'logs');
  }

  jsonlPath(date: string): string {
    return path.join(this.dir(), `${date}.jsonl`);
  }

  summaryPath(date: string): string {
    return path.join(this.dir(), `${date}.md`);
  }

  /**
   * 追加一个事件。**串行写**：多个猫同时写同一个 jsonl，乱序插入会让「重试在前、
   * 失败在后」这类判断失效。返回的 promise 只用于测试里显式等待。
   */
  append(entry: LogEntry): Promise<void> {
    const day = localDate(new Date(entry.ts));
    const previous = this.lastDay;
    this.lastDay = day;
    this.queue = this.queue
      .then(() => this.writeLine(entry, day))
      .catch((error) => this.report(error));
    // 跨日第一条到来时，顺手把昨天的摘要固化下来（不阻塞当前写入）
    if (previous && previous !== day) {
      void this.summary(previous).catch(() => undefined);
    }
    return this.queue;
  }

  flush(): Promise<void> {
    return this.queue;
  }

  private report(error: unknown): void {
    this.onError?.(error instanceof Error ? error.message : String(error));
  }

  private async writeLine(entry: LogEntry, day: string): Promise<void> {
    try {
      await mkdir(this.dir(), { recursive: true });
      await appendFile(this.jsonlPath(day), `${JSON.stringify(entry)}\n`, 'utf8');
    } catch (error) {
      this.report(error);
    }
  }

  /**
   * 失败的重载之后，有没有「重新成功加载过配置」的证据。
   *
   * 两种都算恢复：`system.reload` 成功（手动改回来），或 `system.startup`（进程重启）。
   * 后者更硬：配置真坏时进程会直接退出，根本写不出 startup。
   * 同一天先扫本日，再扫下一天：23:5x 失败、00:0x 重启时，证据落在明天的文件里。
   */
  private async recoveredAfter(entries: LogEntry[], date: string, failed: LogEntry): Promise<boolean> {
    const failedAt = Date.parse(failed.ts);
    if (Number.isNaN(failedAt)) return false;
    const isRecovery = (entry: LogEntry): boolean =>
      entry.type === 'system.startup' || (entry.type === 'system.reload' && entry.data?.ok !== false);
    for (const entry of entries) {
      if (Date.parse(entry.ts) > failedAt && isRecovery(entry)) return true;
    }
    for (const entry of await this.readDay(nextLocalDate(date))) {
      if (Date.parse(entry.ts) > failedAt && isRecovery(entry)) return true;
    }
    return false;
  }

  private async readDay(date: string): Promise<LogEntry[]> {
    let raw = '';
    try {
      raw = await readFile(this.jsonlPath(date), 'utf8');
    } catch {
      return [];
    }
    const entries: LogEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as LogEntry;
        if (parsed && typeof parsed.ts === 'string' && typeof parsed.type === 'string') {
          entries.push(parsed);
        }
      } catch {
        // 跳过坏行
      }
    }
    return entries;
  }

  async query(filter: LogQuery = {}): Promise<LogEntry[]> {
    const now = this.now();
    const since = parseBound(filter.since, false, new Date(now.getTime() - DAY_MS));
    const until = parseBound(filter.until, true, now);
    const fromDay = localDate(since);
    const toDay = localDate(until);
    const limit = Math.min(Math.max(filter.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);

    const dates = (await this.dates()).filter((date) => date >= fromDay && date <= toDay);
    const picked: LogEntry[] = [];
    for (const date of dates) {
      for (const entry of await this.readDay(date)) {
        const at = new Date(entry.ts);
        if (Number.isNaN(at.getTime())) continue;
        if (at < since || at > until) continue;
        if (filter.type && entry.type !== filter.type) continue;
        if (filter.agent && entry.agent !== filter.agent) continue;
        if (filter.level && entry.level !== filter.level) continue;
        picked.push(entry);
      }
    }
    picked.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
    return picked.slice(-limit);
  }

  /**
   * 按天聚合运行状况：3D 小屋的今日概览与「本月 token」都用它。
   * 直接读当日 jsonl，不走 query 的 limit，避免事件一多就把失败记录截掉。
   */
  async stats(from: string, to = from): Promise<LogStats> {
    const [start, end] = from <= to ? [from, to] : [to, from];
    const dates = (await this.dates()).filter((date) => date >= start && date <= end);
    const entries: LogEntry[] = [];
    for (const date of dates) entries.push(...(await this.readDay(date)));

    const runs = entries.filter((entry) => entry.type === 'run.finished');
    const failedRuns = runs.filter((entry) => String(entry.data.status ?? '') !== 'success');
    const tokens = { prompt: 0, completion: 0, total: 0 };
    const agents = new Map<string, AgentRunStat>();

    for (const entry of runs) {
      const agent = entry.agent ?? 'unknown';
      const stat = agents.get(agent) ?? { agent, runs: 0, ok: 0, failed: 0, durationMs: 0, tokens: 0 };
      stat.runs += 1;
      if (String(entry.data.status ?? '') === 'success') stat.ok += 1;
      else stat.failed += 1;
      stat.durationMs += Number(entry.data.duration_ms ?? 0);
      const used = entry.data.tokens as { prompt?: unknown; completion?: unknown } | undefined;
      const prompt = Number(used?.prompt ?? 0) || 0;
      const completion = Number(used?.completion ?? 0) || 0;
      stat.tokens += prompt + completion;
      tokens.prompt += prompt;
      tokens.completion += completion;
      agents.set(agent, stat);
    }
    tokens.total = tokens.prompt + tokens.completion;

    const deliveries = entries.filter((entry) => entry.type === 'delivery.finished');
    const problems = entries
      .filter((entry) => entry.level !== 'info')
      .slice(-8)
      .map((entry) => ({
        ts: entry.ts,
        agent: entry.agent ?? null,
        type: entry.type,
        message: shortText(entry.data.error ?? entry.data.message ?? entry.data.status, 160),
      }));

    return {
      from: start,
      to: end,
      events: entries.length,
      warn: entries.filter((entry) => entry.level === 'warn').length,
      error: entries.filter((entry) => entry.level === 'error').length,
      runs: runs.length,
      failed: failedRuns.length,
      aiErrors: entries.filter((entry) => entry.type === 'ai.error').length,
      deliveries: {
        sent: deliveries.filter((entry) => entry.data.status === 'sent').length,
        failed: deliveries.filter((entry) => entry.data.status !== 'sent').length,
      },
      tokens,
      agents: [...agents.values()].sort((a, b) => b.failed - a.failed || b.runs - a.runs),
      problems,
    };
  }

  /**
   * 某天的运行摘要。
   *
   * `fresh`：忽略缓存重算。健康提醒必须传它——「昨天的重载到底恢复没有」会**被今天的
   * 证据改变**（23:5x 失败、00:0x 重启，证据落在下一天的文件里），而按日切的缓存
   * 是零点翻页时就写好的，比昨天最后一个事件还新，会永远命中旧结论。
   */
  async summary(date: string, opts: { fresh?: boolean } = {}): Promise<string> {
    const target = this.summaryPath(date);
    const source = this.jsonlPath(date);
    const [summaryStat, sourceStat] = await Promise.all([
      stat(target).catch(() => null),
      stat(source).catch(() => null),
    ]);
    // 用严格大于：同一毫秒内先写 .md、再追加 .jsonl 时两者 mtime 可能相等，
    // 相等时按 jsonl 重算，别把刚写的上一份摘要当缓存读回来。
    if (!opts.fresh && summaryStat && (!sourceStat || summaryStat.mtimeMs > sourceStat.mtimeMs)) {
      return readFile(target, 'utf8').catch(() => this.render(date, []));
    }
    return this.render(date, await this.readDay(date));
  }

  async ensureRecentSummaries(days = 2): Promise<void> {
    const now = this.now();
    for (let offset = 1; offset <= days; offset += 1) {
      const date = localDate(new Date(now.getTime() - offset * DAY_MS));
      await this.summary(date).catch(() => undefined);
    }
  }

  async cleanup(): Promise<number> {
    const cutoff = localDate(new Date(this.now().getTime() - this.retentionDays * DAY_MS));
    let removed = 0;
    let entries: string[] = [];
    try {
      entries = await readdir(this.dir());
    } catch {
      return 0;
    }
    for (const name of entries) {
      const match = /^(\d{4}-\d{2}-\d{2})\.(jsonl|md)$/.exec(name);
      if (!match) continue;
      if (match[1]! >= cutoff) continue;
      await rm(path.join(this.dir(), name), { force: true }).catch(() => undefined);
      removed += 1;
    }
    return removed;
  }

  /** 已有日志的日期（升序）。健康检查与排障都用它，别去 readdir 里自己正则。 */
  async dates(): Promise<string[]> {
    let entries: string[] = [];
    try {
      entries = await readdir(this.dir());
    } catch {
      return [];
    }
    return entries
      .map((name) => /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name)?.[1] ?? '')
      .filter((date) => date.length > 0)
      .sort();
  }

  private async render(date: string, entries: LogEntry[]): Promise<string> {
    const lines: string[] = [];
    const warn = entries.filter((entry) => entry.level === 'warn').length;
    const error = entries.filter((entry) => entry.level === 'error').length;
    const runs = entries.filter((entry) => entry.type === 'run.finished');
    const failedRuns = runs.filter((entry) => String(entry.data.status ?? '') !== 'success');
    // 每次进程启动都会写一条 `system.reload {kind:'boot'}`：它只表示「启动时配置加载成功」，
    // 用来把「最后一条重载」翻绿；不算一次人为重载，所以计数与时间线都排除它。
    const reloads = entries.filter((entry) => entry.type === 'system.reload');
    const manualReloads = reloads.filter((entry) => entry.data.kind !== 'boot');
    lines.push(`# meow-house 运行日志 ${date}`, '');
    if (entries.length === 0) {
      lines.push('- 当日没有事件', '');
      return lines.join('\n');
    }
    const retriedTotal = entries.filter((entry) => entry.type === 'trigger.retry').length;
    const deliveryRetries = entries.filter((entry) => entry.type === 'delivery.retry').length;
    lines.push(
      `- 事件：${entries.length} 条（warn ${warn} / error ${error}）`,
      `- 运行：${runs.length} 次（成功 ${runs.length - failedRuns.length} / 失败或超时 ${failedRuns.length}${
        retriedTotal > 0 ? `，其中 ${retriedTotal} 次是重试` : ''
      }）`,
      `- 猫际：修复 ${entries.filter((entry) => entry.type === 'change.applied' && entry.data.source === 'auto').length} 次、提案 ${entries.filter((entry) => entry.type === 'change.proposed').length} 条、越权拒绝 ${entries.filter((entry) => entry.type === 'internal.denied').length} 次`,
      `- 系统：重载 ${manualReloads.length} 次（失败 ${manualReloads.filter((entry) => entry.data.ok === false).length}）、AI 失败 ${entries.filter((entry) => entry.type === 'ai.error').length} 次、投递 ${entries.filter((entry) => entry.type === 'delivery.finished' && entry.data.status === 'sent').length} 成功 / ${entries.filter((entry) => entry.type === 'delivery.finished' && entry.data.status !== 'sent').length} 失败${
        deliveryRetries > 0 ? `（另有 ${deliveryRetries} 次重试成功）` : ''
      }`,
      '',
    );

    lines.push('## 猫的运行', '');
    const byAgent = new Map<string, { count: number; ok: number; bad: number; duration: number; tokens: number }>();
    for (const entry of runs) {
      const agent = entry.agent ?? 'unknown';
      const stat = byAgent.get(agent) ?? { count: 0, ok: 0, bad: 0, duration: 0, tokens: 0 };
      stat.count += 1;
      if (String(entry.data.status ?? '') === 'success') stat.ok += 1;
      else stat.bad += 1;
      stat.duration += Number(entry.data.duration_ms ?? 0);
      const tokens = entry.data.tokens as { prompt?: unknown; completion?: unknown } | undefined;
      stat.tokens += Number(tokens?.prompt ?? 0) + Number(tokens?.completion ?? 0);
      byAgent.set(agent, stat);
    }
    if (byAgent.size === 0) lines.push('（无运行）');
    else {
      lines.push('| 猫 | 次数 | 成功 | 失败/超时（含重试） | 平均耗时 | tokens |', '| --- | --- | --- | --- | --- | --- |');
      for (const [agent, stat] of [...byAgent.entries()].sort((a, b) => b[1].bad - a[1].bad)) {
        lines.push(
          `| ${agent} | ${stat.count} | ${stat.ok} | ${stat.bad} | ${Math.round(stat.duration / stat.count)}ms | ${stat.tokens} |`,
        );
      }
    }
    lines.push('');

    lines.push('## 异常与失败', '');
    // health.* 是报告自己的记账（生成/已存在），不是失败；放这里只会让这一节每天多一行
    // 看不懂的空条目。它们挪到「系统事件」里，带一句说明。
    const problems = entries
      .filter((entry) => entry.level !== 'info' && !entry.type.startsWith('health.'))
      .slice(0, 20);
    if (problems.length === 0) lines.push('（无）');
    for (const entry of problems) lines.push(problemLine(entry));
    lines.push('');

    lines.push('## 猫际协作与越权', '');
    const collab = entries.filter(
      (entry) =>
        entry.type.startsWith('change.') ||
        entry.type === 'internal.denied' ||
        entry.type === 'internal.stale-token' ||
        entry.type === 'agent.sick',
    );
    if (collab.length === 0) lines.push('（无）');
    for (const entry of collab.slice(0, 20)) {
      lines.push(
        `- ${clockOf(entry.ts)} ${entry.type} ${entry.agent ?? '-'} ${shortText(entry.data.target ?? entry.data.url ?? '', 120)}`,
      );
    }
    lines.push('');

    lines.push('## 系统事件', '');
    // 异常类（重载失败、ai.error）已经在「异常与失败」里带原因列过一次，这里只留时间线；
    // health.* 例外，它不进那一节。否则同一段 zod 报错整篇重复两遍，真正要看的那行
    // 反倒被埋在中间。boot 也不播报：同一次启动已经由 system.startup 说过。
    const system = entries.filter(
      (entry) =>
        (entry.type.startsWith('system.') || entry.type.startsWith('health.') || entry.type === 'ai.error') &&
        (entry.level === 'info' || entry.type.startsWith('health.')) &&
        !(entry.type === 'system.reload' && entry.data.kind === 'boot'),
    );
    if (system.length === 0) lines.push('（无）');
    for (const entry of system.slice(0, 20)) lines.push(problemLine(entry));
    lines.push('');

    lines.push('## 需要关注', '');
    const attention: string[] = [];
    // 没过阈值的几项不丢掉，只在摘要里留一句「另有…」；这一节是健康提醒唯一的投递依据，
    // 门槛一松就会天天发微信（单次抖动不该打扰）。
    const muted: string[] = [];
    // 一次班次失败会连带重试（`trigger.retry`），运行记录里就多一条 failed。
    // 这里扣掉重试数，按「真正没补齐的班次」计数——一次触发无论重试几次只算 1 次。
    const retriesByAgent = new Map<string, number>();
    for (const entry of entries) {
      if (entry.type !== 'trigger.retry') continue;
      const agent = entry.agent ?? 'unknown';
      retriesByAgent.set(agent, (retriesByAgent.get(agent) ?? 0) + 1);
    }
    for (const [agent, stat] of byAgent.entries()) {
      const retried = retriesByAgent.get(agent) ?? 0;
      const real = Math.max(0, stat.bad - retried);
      if (real >= ATTENTION_RUN_FAIL_MIN) {
        attention.push(
          retried > 0 ? `${agent} 当日失败 ${real} 次（已扣 ${retried} 次重试）` : `${agent} 当日失败 ${real} 次`,
        );
      } else if (stat.bad >= ATTENTION_RUN_FAIL_MIN) {
        muted.push(`${agent} 记录 ${stat.bad} 次失败，其中 ${retried} 次是重试，实际只有 ${real} 次没补齐`);
      }
    }
    // 「存在 N 条 error 级事件」是兜底项，只数「没人认领」的 error：
    // - `ai.error` / `run.finished` 由上面的按猫失败计数覆盖；
    // - `system.reload` 由下面的重载规则覆盖；
    // - `delivery.nudge` / `delivery.finished` 由投递规则覆盖。
    // 以前只扣掉重试自愈的失败次数，结果已恢复的部署窗口（2 条重载失败 + 1 次失败运行）
    // 既在各自规则里被降级，又在这里被重复计数，凑够 2 条就误发微信。
    const CLAIMED_ERROR_TYPES = new Set([
      'ai.error',
      'run.finished',
      'system.reload',
      'delivery.nudge',
      'delivery.finished',
    ]);
    const strayErrors = entries.filter(
      (entry) => entry.level === 'error' && !CLAIMED_ERROR_TYPES.has(entry.type),
    ).length;
    if (strayErrors >= ATTENTION_ERROR_MIN) attention.push(`存在 ${strayErrors} 条 error 级事件`);
    else if (strayErrors > 0) muted.push(`${strayErrors} 条 error 级事件（不到 ${ATTENTION_ERROR_MIN} 条）`);

    // 越权拒绝只在最近一次健康启动之后仍有发生才叫醒：部署/改配置期间插件清单漏权限
    // 会被 403 拒绝，重启加载新清单后就不再出现（12-19 的 postcat 403 即此类）。
    // 重启前的拒绝仍留在「猫际协作与越权」正文里供人工查看，但不算当前风险。
    const deniedEntries = entries
      .map((entry, index) => ({ entry, index }))
      .filter((item) => item.entry.type === 'internal.denied');
    let lastHealthyBoot = -1;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]!;
      if (entry.type === 'system.reload' && entry.data.kind === 'boot' && entry.data.ok !== false) {
        const errors = entry.data.errors;
        if (!Array.isArray(errors) || errors.length === 0) {
          lastHealthyBoot = i;
          break;
        }
      }
    }
    const deniedNow = deniedEntries.filter((item) => item.index > lastHealthyBoot).length;
    const deniedBeforeBoot = deniedEntries.length - deniedNow;
    if (deniedNow > 0) attention.push(`存在越权拒绝调用 ${deniedNow} 次`);
    if (deniedBeforeBoot > 0) {
      muted.push(`${deniedBeforeBoot} 次越权拒绝调用（随后已健康重启，不计入当前风险）`);
    }
    // 失效 token 不算越权：部署会重建容器，被杀的子进程手里那张票就失效了，
    // 它下一次调内部接口必然 401。只有量级异常（像有人在扫接口）才值得提醒。
    const staleTokens = entries.filter((entry) => entry.type === 'internal.stale-token').length;
    if (staleTokens >= ATTENTION_STALE_TOKEN_MIN) {
      attention.push(`存在 ${staleTokens} 次失效 token 调用（疑似探测）`);
    } else if (staleTokens > 0) {
      muted.push(`${staleTokens} 次失效 token 调用（部署后残留，不计入越权）`);
    }
    const nudges = entries.filter((entry) => entry.type === 'delivery.nudge');
    const missed = nudges.filter((entry) => nudgeCause(entry) === 'missed');
    const failedNudges = nudges.filter((entry) => nudgeCause(entry) === 'failed');
    const healthNudges = nudges.filter((entry) => nudgeCause(entry) === 'health');
    const reissueNudges = nudges.filter((entry) => nudgeCause(entry) === 'reissue');
    if (missed.length >= ATTENTION_NUDGE_MIN) attention.push(`投递兜底补跑 ${missed.length} 次（整点班次漏跑）`);
    else if (missed.length > 0) muted.push(`兜底补跑 ${missed.length} 次（已自动补发）`);
    if (healthNudges.length > 0) muted.push(`健康提醒在班次间隙生成，兜底补发 ${healthNudges.length} 次`);
    if (reissueNudges.length > 0) muted.push(`补发日报提前送达 ${reissueNudges.length} 次`);
    // watchdog 自己叫不动邮差是真故障（不是漏班，也不是正常补发），不设门槛。
    if (failedNudges.length > 0) attention.push(`投递兜底补跑失败 ${failedNudges.length} 次`);
    // 重载失败只有**最后一次仍是失败**才叫醒：手改配置写错 11 秒后改回来，
    // 旧配置一直在生效，系统没有一刻是坏的，不该半夜叫醒人。
    // 判恢复用**全部** reload（含 boot），并允许证据落在下一天。
    const reloadFailures = manualReloads.filter((entry) => entry.data.ok === false).length;
    const lastReload = reloads[reloads.length - 1];
    if (lastReload && lastReload.data.ok === false && !(await this.recoveredAfter(entries, date, lastReload))) {
      attention.push('重载失败且未恢复（仍在跑旧配置）');
    } else if (reloadFailures > 0) {
      muted.push(`重载失败 ${reloadFailures} 次（随后已恢复）`);
    }
    const deliveryFailed = entries.filter(
      (entry) => entry.type === 'delivery.finished' && entry.data.status !== 'sent',
    ).length;
    if (deliveryFailed > 0) attention.push(`投递失败 ${deliveryFailed} 次`);
    if (attention.length === 0) attention.push('无');
    for (const item of attention) lines.push(`- ${item}`);
    if (muted.length > 0) {
      lines.push('', `（另有 ${muted.join('；')}，未达提醒门槛：只看摘要，不发微信）`);
    }
    lines.push('');

    const text = lines.join('\n');
    // 写盘必须等到完成再返回：早先是 fire-and-forget，紧接着第二次 summary() 会 stat 到
    // 刚写的旧 .md（mtime 比 jsonl 还新），读到上一份缓存。
    try {
      await mkdir(this.dir(), { recursive: true });
      await writeFile(this.summaryPath(date), text, 'utf8');
    } catch (error) {
      this.report(error);
    }
    return text;
  }
}
