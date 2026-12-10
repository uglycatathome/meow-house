import { readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { EventLog } from '../logs/logger.js';
import { actorOf, assertOutbox, type Actor, type ActorInput } from '../permissions/capabilities.js';
import { readMd, writeMd } from '../lib/mdFile.js';
import type { HousePaths } from '../paths.js';

/**
 * 投递队列：`data/outbox/<日期>/<id>.md` → 发送成功移到 `data/sent/<月>/<id>.md`。
 *
 * 为什么用文件而不是内存队列：投递要跨进程重启、跨班次、跨天。日报 04:30 入队、
 * 08:00 才发；周报周六 04:00 入队、10:00 才发。队列在磁盘上，重启不会丢信。
 *
 * 三种结果要严格区分，混了就会误报或丢信：
 * - sent      → 移进 sent，记 `delivery.finished` info
 * - retry     → 留在 outbox、attempts+1，记 `delivery.retry` warn（**不是失败**）
 * - deferred  → 渠道额度用完这类，attempts 不动、状态回 pending，等下一班
 */

export const MAX_ATTEMPTS = 3;

/**
 * 渠道临时发不出去（Server酱 当日额度用完是典型）。
 * 这种错误不能记成「失败」：一次额度问题就会把批次烧到 MAX_ATTEMPTS，日报就永久丢了。
 * 保持 pending、原样留在队列里，交给下一班或第二天。
 */
export class DeliveryDeferredError extends Error {
  constructor(message: string) {
    super(message.startsWith('DEFERRED:') ? message : `DEFERRED: ${message}`);
    this.name = 'DeliveryDeferredError';
  }
}

export interface OutboxBatch {
  id: string;
  username: string;
  deliverer: string;
  target: string;
  channels: string[];
  itemCount: number;
  markdown: string;
  status: 'pending' | 'sending' | 'sent' | 'failed';
  attempts: number;
  createdAt: string;
  deliverAt: string;
  error?: string | null;
  deliveries?: Array<{ deliverer: string; target: string; status: string; at: string; error?: string | null }>;
}

export interface OutboxInput {
  id: string;
  username: string;
  deliverer: string;
  target: string;
  channels: string[];
  itemCount: number;
  markdown: string;
  /** 计划送达时间（ISO）。缺省=立即，邮差按这个时间才发。 */
  deliverAt?: string;
}

export interface DeliverOptions {
  deliverer: string;
  send: (batch: OutboxBatch) => Promise<void>;
}

export interface OutboxServiceOptions {
  paths: HousePaths;
  logs?: EventLog;
}

export class OutboxService {
  private readonly dataRoot: string;
  private readonly logs?: EventLog;

  constructor(opts: OutboxServiceOptions) {
    this.dataRoot = opts.paths.data;
    this.logs = opts.logs;
  }

  /**
   * 入队。`actor` 传了就要求 `outbox:write`；内核自己（健康日报、清理）不传。
   *
   * 为什么不放在内部路由判：路由只是入口之一（看门狗、健康报告也入队），
   * 判在服务层才覆盖得住。
   */
  async enqueue(input: OutboxInput, actor?: ActorInput | Actor): Promise<boolean> {
    if (actor) assertOutbox(actorOf(actor), 'write', input.id);
    const outboxFile = this.outboxFile(input.id);
    const sentFile = this.sentFile(input.id);
    if ((await exists(outboxFile)) || (await exists(sentFile))) return false;

    const now = new Date().toISOString();
    await writeMd(
      outboxFile,
      {
        schema: 1,
        id: input.id,
        username: input.username,
        deliverer: input.deliverer,
        target: input.target,
        channels: input.channels,
        item_count: input.itemCount,
        status: 'pending',
        created_at: now,
        deliver_at: input.deliverAt ?? now,
        attempts: 0,
        error: null,
        deliveries: [],
      },
      input.markdown,
    );
    return true;
  }

  /**
   * 同一封（同一 id）还在排队时，用新内容替换掉旧的；已经发出去的不动。
   * 周报要用：周一排进队列的是上一期，周五出了新一版，周六该发新那版。
   */
  async replacePending(input: OutboxInput, actor?: ActorInput | Actor): Promise<'created' | 'replaced' | 'skipped'> {
    if (actor) assertOutbox(actorOf(actor), 'write', input.id);
    const outboxFile = this.outboxFile(input.id);
    const sentFile = this.sentFile(input.id);
    if (await exists(sentFile)) return 'skipped';
    if (!(await exists(outboxFile))) {
      return (await this.enqueue(input)) ? 'created' : 'skipped';
    }
    let current: OutboxBatch;
    try {
      current = parseBatch(await readMd(outboxFile), outboxFile);
    } catch {
      return 'skipped';
    }
    if (current.status === 'sent' || current.status === 'sending') return 'skipped';
    await writeMd(
      outboxFile,
      {
        ...this.frontMatter(current),
        item_count: input.itemCount,
        deliver_at: input.deliverAt ?? current.deliverAt,
        status: current.status,
        attempts: current.attempts,
        error: null,
        deliveries: current.deliveries ?? [],
      },
      input.markdown,
    );
    return 'replaced';
  }

  async latestForUser(
    username: string,
  ): Promise<{ id: string; status: string; at: string; error?: string | null } | null> {
    const files = [
      ...(await collectMarkdown(path.join(this.dataRoot, 'sent'))),
      ...(await collectMarkdown(this.outboxDir())),
    ];
    const rows: Array<{ id: string; status: string; at: string; error?: string | null }> = [];
    for (const file of files) {
      try {
        const { data } = await readMd(file);
        if (String(data.username) !== username) continue;
        rows.push({
          id: String(data.id),
          status: String(data.status),
          at: String(data.created_at),
          error: (data.error as string) ?? null,
        });
      } catch {
        // 跳过损坏文件
      }
    }
    rows.sort((a, b) => (a.id < b.id ? 1 : -1));
    return rows[0] ?? null;
  }

  /**
   * 最新一期「发出去的产品」正文：3D 小屋的长餐桌要读日报全文。
   * 已投递的（data/sent）和还在排队的（data/outbox）一起看，按 id 倒序取第一条，
   * 所以 04:30 生成、08:00 还没发的那份也能读到。
   */
  async latestProductForUser(username: string, channel: string): Promise<{
    id: string;
    status: string;
    channels: string[];
    itemCount: number;
    createdAt: string;
    deliverAt: string;
    markdown: string;
  } | null> {
    const files = [
      ...(await collectMarkdown(path.join(this.dataRoot, 'sent'))),
      ...(await collectMarkdown(this.outboxDir())),
    ];
    const rows: Array<{
      id: string;
      status: string;
      channels: string[];
      itemCount: number;
      createdAt: string;
      deliverAt: string;
      markdown: string;
    }> = [];
    for (const file of files) {
      try {
        const { data, body } = await readMd(file);
        if (String(data.username) !== username) continue;
        const channels = Array.isArray(data.channels) ? data.channels.map(String) : [];
        if (!channels.includes(channel)) continue;
        rows.push({
          id: String(data.id),
          status: String(data.status ?? ''),
          channels,
          itemCount: Number(data.item_count ?? 0),
          createdAt: String(data.created_at ?? ''),
          deliverAt: String(data.deliver_at ?? data.created_at ?? ''),
          markdown: body,
        });
      } catch {
        // 跳过损坏文件
      }
    }
    rows.sort((a, b) => (a.id < b.id ? 1 : -1));
    return rows[0] ?? null;
  }

  /**
   * 某订阅者近期已成功发送的日报。供主编做跨天去重：
   * 发送过的内容会留在 data/sent（数据卷），这里只读，不新增存档。
   */
  async recentSent(
    username: string,
    opts: { days?: number; limit?: number } = {},
  ): Promise<Array<{ id: string; at: string; itemCount: number; markdown: string }>> {
    const days = opts.days ?? 7;
    const limit = opts.limit ?? 10;
    const cutoff = Date.now() - days * 24 * 3600 * 1000;
    const files = await collectMarkdown(path.join(this.dataRoot, 'sent'));
    const rows: Array<{ id: string; at: string; itemCount: number; markdown: string }> = [];
    for (const file of files) {
      try {
        const doc = await readMd(file);
        if (String(doc.data.username) !== username) continue;
        const deliveries = Array.isArray(doc.data.deliveries)
          ? (doc.data.deliveries as Array<{ status?: string; at?: string }>)
          : [];
        const sentAt = [...deliveries].reverse().find((item) => item.status === 'sent')?.at;
        const sentDate = new Date(String(sentAt ?? doc.data.created_at ?? ''));
        if (Number.isNaN(sentDate.getTime()) || sentDate.getTime() < cutoff) continue;
        rows.push({
          id: String(doc.data.id ?? path.basename(file, '.md')),
          at: sentDate.toISOString(),
          itemCount: Number(doc.data.item_count ?? 0),
          markdown: doc.body.trim(),
        });
      } catch {
        // 跳过损坏文件
      }
    }
    rows.sort((a, b) => (a.at < b.at ? 1 : -1));
    return rows.slice(0, limit);
  }

  /** 按 id 读一封：先看还在排队的，再看已发出的；都没有返回 null。 */
  async get(id: string, actor?: ActorInput | Actor): Promise<OutboxBatch | null> {
    if (actor) assertOutbox(actorOf(actor), 'read', id);
    for (const file of [this.outboxFile(id), this.sentFile(id)]) {
      try {
        return parseBatch(await readMd(file), file);
      } catch {
        // 换下一处
      }
    }
    return null;
  }

  /**
   * 待投递批次。默认只返回「已到计划时间」的：日报 04:30 入队、08:00 才发，
   * 周报周六 04:00 入队、10:00 才发，靠的就是这个过滤。
   * dueOnly=false 供按 id 定位批次时用（那时不该关心时间）。
   */
  async pending(
    opts: { dueOnly?: boolean; now?: Date } = {},
    actor?: ActorInput | Actor,
  ): Promise<OutboxBatch[]> {
    if (actor) assertOutbox(actorOf(actor), 'read', 'pending');
    const dueOnly = opts.dueOnly ?? true;
    const now = (opts.now ?? new Date()).getTime();
    const files = await collectMarkdown(this.outboxDir());
    const batches: OutboxBatch[] = [];
    for (const file of files) {
      const batch = parseBatch(await readMd(file), file);
      if (batch.status === 'sent' || batch.attempts >= MAX_ATTEMPTS) continue;
      if (dueOnly) {
        const due = Date.parse(batch.deliverAt);
        // 时间解析不了就当已到点，避免一条脏数据把整只队列堵住
        if (Number.isFinite(due) && due > now) continue;
      }
      batches.push(batch);
    }
    return batches;
  }

  async deliver(id: string, opts: DeliverOptions, actor?: ActorInput | Actor): Promise<void> {
    // `deliver` 是唯一真的会发出去的动作（SMTP / webhook）。单独一项权限，
    // 免得「能写队列」自动等于「能替用户发信」。
    if (actor) assertOutbox(actorOf(actor), 'deliver', id);
    const outboxFile = this.outboxFile(id);
    const batch = parseBatch(await readMd(outboxFile), outboxFile);
    const attempts = batch.attempts + 1;
    const at = new Date().toISOString();

    try {
      await opts.send(batch);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof DeliveryDeferredError) {
        // 额度用完这类：不记 attempts、状态回到 pending，渠道恢复后还能再发
        this.logs?.record(
          'delivery.deferred',
          { deliverer: opts.deliverer, target: batch.target, error: message.slice(0, 300) },
          { level: 'warn' },
        );
        await writeMd(
          outboxFile,
          {
            ...this.frontMatter(batch),
            status: 'pending',
            attempts: batch.attempts,
            error: message,
            deliveries: [
              ...(batch.deliveries ?? []),
              { deliverer: opts.deliverer, target: batch.target, status: 'deferred', at, error: message },
            ],
          },
          batch.markdown,
        );
        throw error;
      }
      // 中间失败不能记 delivery.finished：同一班内会重试三次，第一次 fetch failed、
      // 13 秒后重试成功，却在第二天的健康提醒里变成「投递失败 1 次」把人叫醒
      // （其实一封都没丢）。只有 attempts 用满、这一封再也不会重试时才算真失败。
      const finalAttempt = attempts >= MAX_ATTEMPTS;
      this.logs?.record(
        finalAttempt ? 'delivery.finished' : 'delivery.retry',
        finalAttempt
          ? { deliverer: opts.deliverer, target: batch.target, status: 'failed', error: message.slice(0, 300), attempts }
          : {
              deliverer: opts.deliverer,
              target: batch.target,
              status: 'failed',
              error: message.slice(0, 300),
              attempt: attempts,
              max_attempts: MAX_ATTEMPTS,
            },
        { level: finalAttempt ? 'error' : 'warn' },
      );
      await writeMd(
        outboxFile,
        {
          ...this.frontMatter(batch),
          status: 'failed',
          attempts,
          error: message,
          deliveries: [
            ...(batch.deliveries ?? []),
            { deliverer: opts.deliverer, target: batch.target, status: 'failed', at, error: message },
          ],
        },
        batch.markdown,
      );
      throw error;
    }

    await writeMd(
      this.sentFile(id),
      {
        ...this.frontMatter(batch),
        status: 'sent',
        attempts,
        error: null,
        deliveries: [
          ...(batch.deliveries ?? []),
          { deliverer: opts.deliverer, target: batch.target, status: 'sent', at, error: null },
        ],
      },
      batch.markdown,
    );
    this.logs?.record('delivery.finished', { deliverer: opts.deliverer, target: batch.target, status: 'sent' });
    await unlink(outboxFile).catch(() => undefined);
  }

  private frontMatter(batch: OutboxBatch): Record<string, unknown> {
    return {
      schema: 1,
      id: batch.id,
      username: batch.username,
      deliverer: batch.deliverer,
      target: batch.target,
      channels: batch.channels,
      item_count: batch.itemCount,
      created_at: batch.createdAt,
      deliver_at: batch.deliverAt,
    };
  }

  private outboxDir(): string {
    return path.join(this.dataRoot, 'outbox');
  }

  private outboxFile(id: string): string {
    return path.join(this.outboxDir(), dateDir(id, /\d{4}-\d{2}-\d{2}/), `${id}.md`);
  }

  private sentFile(id: string): string {
    return path.join(this.dataRoot, 'sent', dateDir(id, /\d{4}-\d{2}/), `${id}.md`);
  }
}

/**
 * 目录名从 id 里**找**日期，而不是直接切片：健康提醒的 id 是
 * `health-2026-11-25-admin`，按 `slice(0,10)` 会落到 `health-202/`、
 * `slice(0,7)` 会落到 `health-/` 这种畸形目录里，按月翻存档就找不到。
 */
function dateDir(id: string, pattern: RegExp): string {
  return id.match(pattern)?.[0] ?? 'misc';
}

function parseBatch(doc: { data: Record<string, unknown>; body: string }, file: string): OutboxBatch {
  const data = doc.data;
  return {
    id: String(data.id ?? path.basename(file, '.md')),
    username: String(data.username ?? ''),
    deliverer: String(data.deliverer ?? ''),
    target: String(data.target ?? ''),
    channels: Array.isArray(data.channels) ? data.channels.map(String) : [],
    itemCount: Number(data.item_count ?? 0),
    markdown: doc.body,
    status: (data.status as OutboxBatch['status']) ?? 'pending',
    attempts: Number(data.attempts ?? 0),
    createdAt: String(data.created_at ?? ''),
    deliverAt: String(data.deliver_at ?? ''),
    error: (data.error as string | null | undefined) ?? null,
    deliveries: Array.isArray(data.deliveries) ? (data.deliveries as OutboxBatch['deliveries']) : [],
  };
}

async function collectMarkdown(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectMarkdown(full)));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(full);
    }
  }
  return files;
}

async function exists(file: string): Promise<boolean> {
  try {
    await readMd(file);
    return true;
  } catch {
    return false;
  }
}
