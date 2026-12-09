import { DELIVERY_AGENT } from './cron.js';
import type { OutboxBatch } from './outbox.js';

/**
 * 送信兜底。
 *
 * 曾经出现过 08:00 的邮差没跑：cron 表达式、时区、注册都没问题（同一进程 09:30 的
 * 兜底班次照常触发），但那一班就是没响，日报在 outbox 里躺了一个多小时。小内存 VM
 * 上容器反复重启，整点漏跑是会再发生的。
 *
 * deliver-outbox 本身幂等（只发 pending 且已到点的），所以这里每 10 分钟看一眼：
 * 到点超过 20 分钟、attempts 还是 0 的信，就手动叫一次邮差。
 * attempts > 0 的不碰——那是投递本身失败，让 cron 按自己的节奏重试，
 * 别在这里把 MAX_ATTEMPTS 提前烧掉。
 */

const DEFAULT_OVERDUE_MS = 20 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;
/** 刚试过（哪怕是被推迟）的批次别每 10 分钟再敲一次，渠道多半还没恢复。 */
const RETRY_COOLDOWN_MS = 60 * 60 * 1000;

export function pickOverdue(
  batches: OutboxBatch[],
  now = Date.now(),
  overdueMs = DEFAULT_OVERDUE_MS,
): OutboxBatch[] {
  return batches.filter((batch) => {
    if (batch.attempts > 0) return false;
    if (batch.status === 'sent' || batch.status === 'sending') return false;
    const due = Date.parse(batch.deliverAt);
    // 时间解析不了就当已到点：宁可补跑一次（幂等），也别让脏数据把队列堵死
    if (Number.isFinite(due) && now - due <= overdueMs) return false;
    const lastTry = batch.deliveries?.at(-1)?.at;
    if (lastTry) {
      const triedAt = Date.parse(lastTry);
      if (Number.isFinite(triedAt) && now - triedAt < RETRY_COOLDOWN_MS) return false;
    }
    return true;
  });
}

export interface DeliveryWatchdogOptions {
  outbox: Pick<{ pending: (opts?: { dueOnly?: boolean; now?: Date }) => Promise<OutboxBatch[]> }, 'pending'>;
  nudge: () => Promise<unknown>;
  logs?: {
    record: (
      type: string,
      data?: Record<string, unknown>,
      opts?: { level?: 'info' | 'warn' | 'error'; agent?: string },
    ) => void;
  };
  now?: () => number;
  intervalMs?: number;
  overdueMs?: number;
}

export interface DeliveryWatchdog {
  /** 启动时先看一眼；有积压就立刻补跑。返回补跑的批次数。 */
  runNow: () => Promise<number>;
  stop: () => void;
}

export function startDeliveryWatchdog(options: DeliveryWatchdogOptions): DeliveryWatchdog {
  const { outbox, nudge, logs } = options;
  const now = options.now ?? (() => Date.now());
  const overdueMs = options.overdueMs ?? DEFAULT_OVERDUE_MS;
  let busy = false;

  async function tick(reason: string): Promise<number> {
    if (busy) return 0;
    busy = true;
    try {
      const due = await outbox.pending({ dueOnly: true });
      const stale = pickOverdue(due, now(), overdueMs);
      if (stale.length === 0) return 0;
      logs?.record(
        'delivery.nudge',
        {
          reason,
          pending: stale.length,
          oldest: stale[0]?.id ?? null,
          overdue_ms: now() - Date.parse(stale[0]!.deliverAt),
        },
        { level: 'warn', agent: DELIVERY_AGENT },
      );
      await nudge();
      return stale.length;
    } catch (error) {
      logs?.record(
        'delivery.nudge',
        { reason, error: error instanceof Error ? error.message : String(error) },
        { level: 'error' },
      );
      return 0;
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(() => {
    void tick('interval');
  }, options.intervalMs ?? DEFAULT_INTERVAL_MS);
  timer.unref?.();

  return {
    runNow: () => tick('startup'),
    stop: () => clearInterval(timer),
  };
}
