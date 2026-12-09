import type { ConfigStore } from '../config/configStore.js';
import type { EventLog } from '../logs/logger.js';
import { localDate, type LogStore } from '../logs/store.js';

/**
 * 每日健康提醒：读「昨天」的运行摘要，只有「需要关注」一节有内容时才投递。
 *
 * 这是整屋里唯一「会主动找人」的东西，所以门槛全在日志摘要里定（见 logs/store.ts），
 * 这里只做三件事：取摘要 → 判断要不要发 → 投给启用了订阅的管理员。
 */

/** 投递队列的最小接口。真正的 OutboxService 在 P1 第 3 段接入，这里不 import 它。 */
export interface HealthOutboxPort {
  enqueue(input: {
    id: string;
    username: string;
    deliverer: string;
    target: string;
    channels: string[];
    itemCount: number;
    markdown: string;
    deliverAt?: string;
  }): Promise<boolean>;
}

export interface HealthReporterOptions {
  config: ConfigStore;
  outbox: HealthOutboxPort;
  logStore: LogStore;
  logs: EventLog;
  now?: () => Date;
  reportHour?: number;
}

export type HealthStatus = 'skipped' | 'ok' | 'reported';

export interface HealthRunResult {
  status: HealthStatus;
  date: string;
  issues: string[];
  recipients: string[];
}

const DAY_MS = 24 * 3600 * 1000;
const ATTENTION_HEADING = '## 需要关注';

/** 从摘要里取出「需要关注」的条目（去掉占位的「无」）。 */
export function extractAttention(summary: string): string[] {
  const index = summary.indexOf(ATTENTION_HEADING);
  if (index < 0) return [];
  return summary
    .slice(index + ATTENTION_HEADING.length)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2).trim())
    .filter((item) => item.length > 0 && item !== '无');
}

export function buildHealthReport(date: string, summary: string, issues: string[]): string {
  return [
    `# meow-house 健康提醒 ${date}`,
    '',
    '需要关注：',
    ...issues.map((issue) => `- ${issue}`),
    '',
    '## 日志摘要',
    '',
    summary,
    '',
  ].join('\n');
}

export class HealthReporter {
  private readonly now: () => Date;
  private readonly reportHour: number;
  private lastRunDate: string | null = null;

  constructor(private readonly opts: HealthReporterOptions) {
    this.now = opts.now ?? (() => new Date());
    this.reportHour = opts.reportHour ?? 8;
  }

  async run(options: { force?: boolean } = {}): Promise<HealthRunResult> {
    const now = this.now();
    const today = localDate(now);
    const yesterday = localDate(new Date(now.getTime() - DAY_MS));
    if (!options.force && now.getHours() < this.reportHour) {
      return { status: 'skipped', date: yesterday, issues: [], recipients: [] };
    }
    if (!options.force && this.lastRunDate === today) {
      return { status: 'skipped', date: yesterday, issues: [], recipients: [] };
    }
    this.lastRunDate = today;

    // 必须重算：昨天的「重载到底恢复没有」会被今天的证据改写（23:5x 失败、00:0x 重启时，
    // boot/startup 落在今天的文件里），而按日切的那份 md 是零点翻页时就写好的，
    // mtime 比昨天最后一个事件还新，直接读缓存会永远停在「未恢复」上。
    const summary = await this.opts.logStore.summary(yesterday, { fresh: true });
    const issues = extractAttention(summary);
    if (issues.length === 0) {
      this.opts.logs.record('health.ok', { date: yesterday });
      return { status: 'ok', date: yesterday, issues, recipients: [] };
    }

    const admins = new Set(
      this.opts.config
        .getUsers()
        .filter((user) => user.role === 'admin' && user.status === 'active')
        .map((user) => user.username),
    );
    const recipients: string[] = [];
    const markdown = buildHealthReport(yesterday, summary, issues);
    for (const subscription of this.opts.config.getSubscriptions()) {
      if (!subscription.enabled || !admins.has(subscription.username)) continue;
      const created = await this.opts.outbox.enqueue({
        id: `health-${yesterday}-${subscription.username}`,
        username: subscription.username,
        deliverer: subscription.deliverer,
        target: subscription.target,
        channels: ['health'],
        itemCount: issues.length,
        markdown,
      });
      if (created) recipients.push(subscription.username);
    }

    // 队列里已经有一份（同一天重复启动、容器被重建）就只记 info：
    // 之前无条件记 warn，一天重启 15 次就攒出 15 条 health.report，
    // 把第二天摘要里的 warn 数从 2 顶到 17，健康报告自己被自己刷屏。
    const fresh = recipients.length > 0;
    this.opts.logs.record(
      fresh ? 'health.report' : 'health.exists',
      { date: yesterday, issues, recipients },
      { level: fresh ? 'warn' : 'info' },
    );
    return { status: 'reported', date: yesterday, issues, recipients };
  }
}
