import chokidar, { type FSWatcher } from 'chokidar';
import { Cron } from 'croner';
import path from 'node:path';
import type { EventBus, InternalEvent } from '../events/bus.js';
import type { EventLog } from '../logs/logger.js';
import type { LogEntry, LogStore } from '../logs/store.js';
import type { AgentEventPort, RunOptions, RunResult } from './runner.js';
import type { AgentMetaV3, ResolvedAction, TriggerType } from './types.js';

/** 名册只需要这三个方法；不直接依赖 AgentRegistry 类，测试可以给一只假猫。 */
export interface AgentRegistryPort {
  list(): AgentMetaV3[];
  get(id: string): AgentMetaV3 | undefined;
  resolved(id: string): ResolvedAction[];
}

/** 运行器只需要 `run`；健康检查的 `activeAgents` 在别处注入。 */
export interface AgentRunnerPort {
  run(
    agent: AgentMetaV3,
    actions: ResolvedAction[],
    trigger: TriggerType,
    options?: RunOptions,
  ): Promise<RunResult>;
}

export interface SchedulerOptions {
  registry: AgentRegistryPort;
  runner: AgentRunnerPort;
  /** 数据根目录（`data/`）。只监听 `<data>/inbox`；`channels` 由写入方调用 notifyDataFile 通知。 */
  dataDir: string;
  hub?: AgentEventPort;
  events?: EventBus;
  debounceMs?: number;
  logs?: EventLog;
  /** 只读查询，用来判断「今天这一班到底跑没跑」；不给就不做补跑。 */
  logStore?: Pick<LogStore, 'query'>;
  now?: () => Date;
  catchUpIntervalMs?: number;
  catchUpGraceMs?: number;
  /** 配置驱动的 cron（如周报送达时刻）：reload 时重建，面板改完下次投递即生效。 */
  dynamicCron?: () => Array<{ id: string; agent: string; cron: string }>;
  /** 关掉文件监听（测试与「只跑一次」的场景）。 */
  watch?: boolean;
}

const DEFAULT_CATCHUP_INTERVAL_MS = 10 * 60 * 1000;
/** 到点后宽限 10 分钟再补：croner 偶尔晚几秒，别刚过点就判它漏了。 */
const DEFAULT_CATCHUP_GRACE_MS = 10 * 60 * 1000;

/** 同一个本地日的零点。 */
function startOfDay(now: Date): Date {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  return day;
}

function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * 某条 cron 在今天的第一班该在什么时候跑；今天没有这一班（周更限定日）就返回 null。
 *
 * croner 的 `nextRun(previous)` 是「给定时刻之后的下一次」，所以从今天零点起算正好是
 * 当天第一班，与当前几点无关——补跑判断要的正是这个时刻，而不是「从现在往后的下一次」。
 */
export function expectedFirstRunToday(pattern: string, now: Date): Date | null {
  const dayStart = startOfDay(now);
  let probe: Cron | null = null;
  try {
    probe = new Cron(pattern, { paused: true });
    const first = probe.nextRun(dayStart);
    if (!first) return null;
    return sameLocalDay(first, now) ? first : null;
  } catch {
    return null;
  } finally {
    probe?.stop();
  }
}

export type RunHistory = 'done' | 'running' | 'none';

/**
 * 今天到目前为止，这只猫的状态：
 * - done：有跑完过一次（不管成没成功），不该再补；
 * - running：有一次 run.started 还没配对 run.finished，且还在超时窗口内
 *   （可能正跑着，也可能是刚被部署掐掉的孤儿——超过 timeoutSec+5min 就按孤儿算）；
 * - none：今天一次都没跑过。
 */
export function classifyRunHistory(entries: LogEntry[], opts: { now: Date; timeoutSec: number }): RunHistory {
  if (entries.some((entry) => entry.type === 'run.finished')) return 'done';
  const starts = entries.filter((entry) => entry.type === 'run.started');
  const last = starts.at(-1);
  if (!last) return 'none';
  const liveWindowMs = Math.max(opts.timeoutSec, 1) * 1000 + 5 * 60 * 1000;
  return opts.now.getTime() - Date.parse(last.ts) < liveWindowMs ? 'running' : 'none';
}

export class Scheduler {
  private readonly registry: AgentRegistryPort;
  private readonly runner: AgentRunnerPort;
  private readonly dataDir: string;
  private readonly hub?: AgentEventPort;
  private readonly events: EventBus | undefined;
  private readonly debounceMs: number;
  private readonly logs?: EventLog;
  private readonly logStore?: Pick<LogStore, 'query'>;
  private readonly now: () => Date;
  private readonly catchUpIntervalMs: number;
  private readonly catchUpGraceMs: number;
  private readonly dynamicCron?: () => Array<{ id: string; agent: string; cron: string }>;
  private readonly shouldWatch: boolean;

  private jobs: Cron[] = [];
  private dynamicJobs: Cron[] = [];
  private catchUpTimer: NodeJS.Timeout | null = null;
  private watcher: FSWatcher | null = null;
  private readonly chains = new Map<string, Promise<RunResult | null>>();
  private readonly debounce = new Map<string, NodeJS.Timeout>();
  private readonly caughtUp = new Set<string>();

  constructor(opts: SchedulerOptions) {
    this.registry = opts.registry;
    this.runner = opts.runner;
    this.dataDir = opts.dataDir;
    this.hub = opts.hub;
    this.events = opts.events;
    this.debounceMs = opts.debounceMs ?? 5000;
    this.logs = opts.logs;
    this.logStore = opts.logStore;
    this.now = opts.now ?? (() => new Date());
    this.catchUpIntervalMs = opts.catchUpIntervalMs ?? DEFAULT_CATCHUP_INTERVAL_MS;
    this.catchUpGraceMs = opts.catchUpGraceMs ?? DEFAULT_CATCHUP_GRACE_MS;
    this.dynamicCron = opts.dynamicCron;
    this.shouldWatch = opts.watch ?? true;
  }

  start(): void {
    this.registerCron();
    this.registerDynamicCron();
    // agent.sick 是唯一靠总线传的触发：医生猫订阅它，链与父运行由这里补全
    this.events?.on('agent.sick', (event) => this.onInternalEvent(event));

    if (this.shouldWatch) {
      // 只监听 inbox：那里是外部直接落盘的地方，文件量由投递决定，很小。
      // **不监听 channels**：每条稿件一个文件、按保留期累积，chokidar 递归监听会随
      // 历史文件线性增长，最终耗尽 fs.inotify.max_user_watches 并抛 ENOSPC
      // （线上 VM 2026-12-18 因此在 04:11 起崩溃循环一整天，08:00 日报连续漏发）。
      // 频道事件改由 DataService 在写盘成功后调用 notifyDataFile，语义不变，
      // 且与历史文件数量无关。
      this.watcher = chokidar.watch(path.join(this.dataDir, 'inbox'), {
        ignoreInitial: true,
        depth: 4,
      });
      this.watcher.on('add', (file) => this.notifyDataFile(file));
      // 监听器出错（ENOSPC / 权限等）不能变成未捕获异常把整个进程带走：
      // 频道事件还有 DataService 的写盘通知兜底，这里降级为一条告警。
      this.watcher.on('error', (error) => {
        this.logs?.record(
          'system.watch',
          { error: error instanceof Error ? error.message : String(error) },
          { level: 'warn' },
        );
      });
    }

    // 补跑：启动时先看一眼（覆盖「重启期间漏掉的那班」），之后每 10 分钟看一次
    // （覆盖「进程活着但 croner 没响」——2026-11-24 08:00 与 11-25 04:00 都是这种）。
    void this.catchUpMissed();
    this.catchUpTimer = setInterval(() => void this.catchUpMissed(), this.catchUpIntervalMs);
    this.catchUpTimer.unref?.();
  }

  /** 名册变了（改了 agent.md / 装了新猫）就重建静态班次。 */
  async reload(): Promise<void> {
    for (const job of this.jobs) job.stop();
    this.jobs = [];
    this.registerCron();
    this.reloadDynamicCron();
  }

  /** 只重建配置驱动的 cron：改送达时间时不动 agent 的静态班次。 */
  reloadDynamicCron(): void {
    for (const job of this.dynamicJobs) job.stop();
    this.dynamicJobs = [];
    this.registerDynamicCron();
  }

  private registerDynamicCron(): void {
    if (!this.dynamicCron) return;
    let triggers: Array<{ id: string; agent: string; cron: string }>;
    try {
      triggers = this.dynamicCron();
    } catch (error) {
      this.logs?.record('system.reload', { kind: 'dynamic-cron', ok: false, errors: [String(error)] }, { level: 'error' });
      return;
    }
    for (const item of triggers) {
      if (!this.registry.get(item.agent)) {
        this.logs?.record(
          'system.reload',
          { kind: 'dynamic-cron', ok: false, errors: [`${item.id}: agent ${item.agent} 不存在`] },
          { level: 'error' },
        );
        continue;
      }
      try {
        this.dynamicJobs.push(
          new Cron(item.cron, () => {
            void this.enqueue(item.agent, 'cron');
          }),
        );
      } catch (error) {
        this.logs?.record(
          'system.reload',
          { kind: 'dynamic-cron', ok: false, errors: [`${item.id}: ${String(error)}`] },
          { level: 'error' },
        );
      }
    }
  }

  private registerCron(): void {
    for (const agent of this.registry.list()) {
      for (const trigger of agent.triggers) {
        if (!trigger.cron) continue;
        this.jobs.push(
          new Cron(trigger.cron, () => {
            void this.enqueue(agent.id, 'cron');
          }),
        );
      }
    }
  }

  /**
   * 补跑：只补「今天最早那一班」，而且只在今天一次都没跑完过的时候补。
   *
   * 为什么不是「每个 trigger 各自补」：编辑猫有 04:30/10:00/17:30 三班，
   * 04:30 成功之后 10:00 那班没必要补（再跑一遍只是再花一次 token），
   * 真正的故障形态是「早上那一班整班没响」。同理，09:30 兜底班次跑过了也算跑过。
   */
  async catchUpMissed(): Promise<string[]> {
    if (!this.logStore) return [];
    const now = this.now();
    const dayStart = startOfDay(now);
    const fired: string[] = [];

    for (const agent of this.registry.list()) {
      if (agent.limits.misfire !== 'run_once') continue;

      let expected: Date | null = null;
      for (const trigger of agent.triggers) {
        if (!trigger.cron) continue;
        const first = expectedFirstRunToday(trigger.cron, now);
        if (first && (!expected || first.getTime() < expected.getTime())) expected = first;
      }
      if (!expected) continue;
      if (now.getTime() < expected.getTime() + this.catchUpGraceMs) continue;

      const key = `${agent.id}@${dayStart.toISOString()}`;
      if (this.caughtUp.has(key)) continue;

      const entries = await this.logStore.query({
        agent: agent.id,
        since: dayStart.toISOString(),
        until: now.toISOString(),
      });
      const history = classifyRunHistory(entries, { now, timeoutSec: agent.limits.timeoutSec });
      // 跑完过：今天不用再补；正在跑（或刚被掐、还在超时窗口内）：下一轮再看，先不占坑
      if (history === 'done') {
        this.caughtUp.add(key);
        continue;
      }
      if (history === 'running') continue;

      this.caughtUp.add(key);
      this.logs?.record(
        'trigger.catchup',
        {
          expected: expected.toISOString(),
          delayed_min: Math.round((now.getTime() - expected.getTime()) / 60000),
        },
        { level: 'warn', agent: agent.id },
      );
      // 触发来源写 'cron' 而不是 'catchup'：动作里判断「要不要按计划时间发信」看的就是
      // `trigger === 'manual'` 之外都算计划班次，老仓补跑也是按 'cron' 记的，别改。
      void this.enqueue(agent.id, 'cron');
      fired.push(agent.id);
    }
    return fired;
  }

  async stop(): Promise<void> {
    for (const job of this.jobs) job.stop();
    this.jobs.length = 0;
    for (const job of this.dynamicJobs) job.stop();
    this.dynamicJobs.length = 0;
    if (this.catchUpTimer) clearInterval(this.catchUpTimer);
    this.catchUpTimer = null;

    for (const timer of this.debounce.values()) clearTimeout(timer);
    this.debounce.clear();

    const watcher = this.watcher;
    this.watcher = null;
    if (watcher) await watcher.close();
  }

  /**
   * 入队。**同一只猫永远串行**：第二次触发接在上一次后面，不会并发跑两班。
   * 这是老仓 2026-11 的教训——并发的两班同时写同一批记录，去重键互相看不见，
   * 结果是同一篇文章进两次日报。
   */
  enqueue(agentId: string, trigger: TriggerType, options: RunOptions = {}): Promise<RunResult | null> {
    this.logs?.record(
      'trigger.queued',
      {
        trigger,
        chain: options.chain ?? [],
        depth: options.depth ?? 0,
        parent_run: options.parentRunId ?? null,
        authorized_targets: options.authorizedTargets ?? [],
      },
      { agent: agentId },
    );
    const previous = this.chains.get(agentId) ?? Promise.resolve(null);
    const next = previous.catch(() => null).then(() => this.execute(agentId, trigger, options));
    this.chains.set(agentId, next);
    return next;
  }

  private async execute(agentId: string, trigger: TriggerType, options: RunOptions): Promise<RunResult | null> {
    const agent = this.registry.get(agentId);
    if (!agent) {
      this.logs?.record('trigger.skipped', { trigger, reason: 'agent-not-found' }, { level: 'warn', agent: agentId });
      return null;
    }

    const attempts = 1 + Math.max(0, agent.limits.retries);
    let last: RunResult | null = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) {
        this.logs?.record('trigger.retry', { trigger, attempt }, { level: 'warn', agent: agentId });
      }
      last = await this.runner.run(agent, this.registry.resolved(agentId), trigger, options);
      // 只有 success 才值得立刻收手；partial 说明这一步失败了但整条链走完，重试也救不回
      if (last.status === 'success') return last;
    }
    return last;
  }

  /**
   * 数据文件落盘 → 频道事件。主要调用方是 DataService（写完记录后直接通知），
   * inbox 的 chokidar 监听是兜底（外部脚本直接放文件时也能触发）。
   *
   * 用相对路径取 zone/channel，不按 `split('data')` 找：
   * `dataDir` 允许被 `MEOW_ROOT` 改到任何位置，目录名不必叫 `data`。
   *
   * 做成公开方法是为了可测：chokidar 的时序在 CI 上不可控，测试直接喂路径即可，
   * 监听器只是它的一个调用方。
   */
  notifyDataFile(file: string): void {
    const relative = path.relative(this.dataDir, file);
    if (!relative || relative.startsWith('..')) return;
    const parts = relative.split(path.sep);
    const zone = parts[0];
    const channel = parts[1];
    if ((zone !== 'inbox' && zone !== 'channels') || !channel) return;
    if (this.debounce.has(channel)) return;

    // 一次抓取会连着写十几条记录，逐条触发等于让同一只猫排十几次队
    const timer = setTimeout(() => {
      this.debounce.delete(channel);
      this.fireEvent(channel);
    }, this.debounceMs);
    timer.unref?.();
    this.debounce.set(channel, timer);
  }

  private fireEvent(channel: string): void {
    const eventName = `channel:${channel}`;
    for (const agent of this.registry.list()) {
      if (agent.triggers.some((trigger) => trigger.event === eventName)) {
        void this.enqueue(agent.id, 'event');
      }
    }
    this.hub?.publish('data.changed', { channel });
  }

  /**
   * 总线事件 → 猫的班次。`agent.sick` 会带上「谁病了」，链里已有它就不再回头触发，
   * 深度到 3 就断：医生猫治不好再叫医生猫，只会烧 token。
   */
  private onInternalEvent(event: InternalEvent): void {
    const sourceAgent = typeof event.payload.agentId === 'string' ? event.payload.agentId : '';
    const parentChain = Array.isArray(event.payload.chain)
      ? event.payload.chain.filter((value): value is string => typeof value === 'string')
      : [];
    const chain = sourceAgent ? [...parentChain, sourceAgent] : parentChain;
    const depth = chain.length;
    if (depth >= 3) return;

    for (const agent of this.registry.list()) {
      if (!agent.triggers.some((trigger) => trigger.event === event.name)) continue;
      if (chain.includes(agent.id)) continue;
      void this.enqueue(agent.id, 'agent', {
        input: event.payload,
        parentRunId: sourceAgent ? String(event.payload.runId ?? '') || null : null,
        chain,
        depth,
        authorizedTargets: event.name === 'agent.sick' && sourceAgent ? [sourceAgent] : [],
      });
    }
  }
}
