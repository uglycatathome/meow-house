import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import type { EventBus } from '../events/bus.js';
import { newRunId } from '../lib/ids.js';
import { readMd, writeMd } from '../lib/mdFile.js';
import type { EventLog } from '../logs/logger.js';
import type { HousePaths } from '../paths.js';
import { CapabilitySet } from '../permissions/capabilities.js';
import { quotaLimitsOf, RunQuota } from './quota.js';
import { actionContextOf, type RunContext, type RunContextStore } from './runContext.js';
import type { AgentStateStore } from './state.js';
import type {
  ActionRunState,
  AgentMetaV3,
  AgentRuntimeState,
  CatState,
  ResolvedAction,
  RunStatus,
  RunUsage,
  TriggerType,
} from './types.js';

/**
 * 运行记录放 `data/runs/<agent>/`，**不能**放 `agents/<agent>/runs/`。
 *
 * VM 上只有 `config/`、`data/`、`runtime/` 是挂载卷，`/app/agents` 是镜像内容：
 * 写在 agents 下的运行记录每次重建镜像就跟着消失。2026-11-26 查实线上
 * 《agents/<id>/runs》全没了，于是「某天某个源抓了几条」永远查不到。
 */
export function runsDir(paths: HousePaths, agentId: string): string {
  return path.join(paths.data, 'runs', agentId);
}

export interface RunOptions {
  input?: unknown;
  parentRunId?: string | null;
  chain?: string[];
  depth?: number;
  authorizedTargets?: string[];
}

export interface RunResult {
  runId: string;
  agentId: string;
  trigger: TriggerType;
  status: RunStatus;
  /** 进程内执行没有真进程退出码，按状态折算：成功/部分成功 0、失败 1、超时 null */
  exitCode: number | null;
  startedAt: string;
  finishedAt: string;
  summary: string;
  usage: RunUsage;
  actions: ActionRunState[];
  /** action 自己 `log()` 出来的行，写进运行记录的「标准输出」 */
  output: string;
  /** 失败/部分成功时的错误摘要（多条用换行拼） */
  error: string;
  chain: string[];
  depth: number;
  parentRunId: string | null;
}

export interface LastRun {
  runId: string;
  status: string;
  trigger: string;
  started_at: string;
  finished_at: string;
  summary: string;
  chain: string[];
  depth: number;
  parentRunId: string | null;
  actions: ActionRunState[];
}

export const MAX_OUTPUT = 8000;

/**
 * 输出截断：留头也留尾。
 *
 * 只留尾巴的版本踩过坑：`Error: 提示词动作返回的不是 JSON` 那一行连同前几帧一起被切掉，
 * 日报里只剩半截 `file:///…/run.mjs:2260`。头 40% 保现场，尾 60% 保最后抛出的位置。
 */
export function clipOutput(text: string, max = MAX_OUTPUT): string {
  if (text.length <= max) return text;
  const head = text.slice(0, Math.floor(max * 0.4));
  const tail = text.slice(-(max - Math.floor(max * 0.4)));
  return `${head}\n…（中间省略 ${text.length - max} 字）…\n${tail}`;
}

function meaningfulLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function lastMeaningfulLine(text: string): string {
  return (meaningfulLines(text).at(-1) ?? '').slice(0, 300);
}

/**
 * 失败摘要：第一行通常才是人话（`Error: ...`），最后一行只是栈尾。
 * 2026-11-24 记者猫那两次失败只留了栈尾，等于没留。取开头两行 + 结尾一行。
 */
export function summarizeFailure(errorText: string, fallback: string): string {
  const lines = meaningfulLines(errorText);
  if (lines.length === 0) return fallback;
  const head = lines.slice(0, 2).join(' ⏎ ').slice(0, 240);
  const tail = lines.at(-1) ?? '';
  if (!tail || head.includes(tail)) return head;
  return `${head} … ${tail.slice(0, 120)}`;
}

/** SSE 只需要一个 publish，不必为了发一行事件去依赖整个 hub（P5 才定它的实现）。 */
export interface AgentEventPort {
  publish(topic: string, payload: Record<string, unknown>, options?: { adminOnly?: boolean }): void;
}

/**
 * action 执行器：把 `ResolvedAction` 映射成可调用的函数。
 *
 * 这是本段最重要的一个接缝——运行器只管「按顺序跑、记状态、写记录」，
 * 不关心动作是抓取、调用模型还是投递。「怎么跑」由装配层注入：
 * 第 4 段只有测试里的假执行器，第 5/6 段接上 DataService / AiService / Outbox。
 */
export interface ActionHandler {
  (hooks: ActionRunHooks): unknown | Promise<unknown>;
}

export interface ActionExecutor {
  /** 返回 `null` 表示这一步只声明了 prompt 或此执行器不认识它，运行器会判失败而不是静默跳过。 */
  resolve(action: ResolvedAction): ActionHandler | null;
  /**
   * 内存配额由谁计量。
   *
   * - `plugin`：执行器在**独立子进程**里量（P4 的 `ScriptActionExecutor`），
   *   运行器不再量内核 RSS——否则「别的猫吃了内存」会算在这只猫头上。
   * - 不声明：进程内执行器，退回「量整个内核」的粗粒度熔断（P3 行为）。
   */
  readonly memoryQuota?: 'plugin';
  /** 关屋时收尸（杀还活着的子进程）。进程内执行器不需要。 */
  dispose?(): void;
}

/** action 能看到的全部宿主能力。**没有文件系统、没有环境变量**——与插件契约一致。 */
export interface ActionRunHooks {
  readonly agentId: string;
  readonly runId: string;
  readonly trigger: TriggerType;
  readonly chain: readonly string[];
  readonly depth: number;
  readonly parentRunId: string | null;
  readonly authorizedTargets: readonly string[];
  readonly action: ResolvedAction;
  readonly input: unknown;
  /**
   * 本次运行的一次性票。P1 在进程内跑动作时，执行器拿它调内部路由；
   * P4 把它交给子进程（就是老仓的 `MIMI_TOKEN`）。
   */
  readonly runToken: string;
  /**
   * 整班的截止时刻（毫秒）。子进程执行器据此**真的杀掉**跑飞的动作——
   * P1–P3 只能判负杀不掉（IO 已经发出去撤不回来），这是 P4 补上的那半边。
   */
  readonly deadlineAt?: number;
  /** 整班超时秒数，超时文案要带它（运维靠「超时」两个字搜日志）。 */
  readonly timeoutSec?: number;
  /**
   * 这只插件的内存上限（字节，0 = 不限）。子进程执行器自己量、自己杀；
   * 进程内执行器会忽略它，运行器改用自己的 `RunQuota.assertMemory()`。
   */
  readonly memoryLimitBytes?: number;
  /** 追加一行到运行记录的「标准输出」 */
  log(message: string): void;
  addUsage(usage: RunUsage): void;
  setState(state: CatState): void;
}

export interface AgentRunnerOptions {
  paths: HousePaths;
  state: AgentStateStore;
  executor: ActionExecutor;
  events?: EventBus;
  logs?: EventLog;
  hub?: AgentEventPort;
  /**
   * 内部路由要的 token → 上下文表。传了就登记本次运行，
   * P4 把动作放回子进程时，子进程手里的 token 才解析得出东西。
   */
  runCtx?: RunContextStore;
  now?: () => Date;
}

function zeroUsage(): RunUsage {
  return { prompt: 0, completion: 0 };
}

/** 与老仓 runActions 一致：数组按元素个数，`{items: []}` 按 items 个数，其余算不出。 */
function countOf(value: unknown): number | null {
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === 'object' && Array.isArray((value as { items?: unknown[] }).items)) {
    return (value as { items: unknown[] }).items.length;
  }
  return null;
}

/** 超时的哨兵值：用它区分「动作返回了 undefined」与「时间到了」。 */
const DEADLINE = Symbol('deadline');

export class AgentRunner {
  private readonly paths: HousePaths;
  private readonly state: AgentStateStore;
  private readonly executor: ActionExecutor;
  private readonly events?: EventBus;
  private readonly logs?: EventLog;
  private readonly hub?: AgentEventPort;
  private readonly runCtx?: RunContextStore;
  private readonly now: () => Date;
  /** 正在跑的 run（key 唯一，value 是猫的 id）：`/api/health` 靠它判断能否重启。 */
  private readonly active = new Map<string, string>();

  constructor(opts: AgentRunnerOptions) {
    this.paths = opts.paths;
    this.state = opts.state;
    this.executor = opts.executor;
    this.events = opts.events;
    this.logs = opts.logs;
    this.hub = opts.hub;
    this.runCtx = opts.runCtx;
    this.now = opts.now ?? (() => new Date());
  }

  /** 正在跑的猫（id 去重）。部署脚本靠它判断「现在重启会不会打断班次」。 */
  activeAgents(): string[] {
    return [...new Set(this.active.values())];
  }

  private transition(
    agentId: string,
    state: CatState,
    patch: Partial<AgentRuntimeState> = {},
  ): AgentRuntimeState {
    const next = this.state.set(agentId, state, patch);
    this.hub?.publish('agent.state', { agentId, ...next });
    return next;
  }

  async run(
    agent: AgentMetaV3,
    actions: ResolvedAction[],
    trigger: TriggerType,
    options: RunOptions = {},
  ): Promise<RunResult> {
    const runId = newRunId();
    const marker = `${agent.id}:${runId}`;
    this.active.set(marker, agent.id);
    try {
      return await this.runOnce(runId, agent, actions, trigger, options);
    } finally {
      this.active.delete(marker);
    }
  }

  private async runOnce(
    runId: string,
    agent: AgentMetaV3,
    actions: ResolvedAction[],
    trigger: TriggerType,
    options: RunOptions,
  ): Promise<RunResult> {
    const startedAt = this.now().toISOString();
    const previousState = this.state.get(agent.id);
    const chain = options.chain ?? [];
    const depth = options.depth ?? 0;
    const parentRunId = options.parentRunId ?? null;
    const authorizedTargets = options.authorizedTargets ?? [];

    this.logs?.record(
      'run.started',
      { trigger, chain, depth, parent_run: parentRunId },
      { agent: agent.id, runId },
    );

    this.transition(agent.id, 'working', { room: actions[0]?.room ?? 'living-room' });
    this.hub?.publish('agent.running', { agentId: agent.id, runId, trigger });

    // 四类配额：timeout（整班一个截止点）、tokens（AI 调用前判）、
    // outputBytes（每步序列化后判）、memory（每步开始前粗判）。
    // 数值来自 `agent.md` 的 limits，缺省保持老行为（token/内存不限，输出 8MB）。
    const quota = new RunQuota({
      limits: quotaLimitsOf(agent.limits),
      deadlineAt: this.now().getTime() + Math.max(agent.limits.timeoutSec, 1) * 1000,
      now: () => this.now().getTime(),
    });
    const deadline = quota.deadlineAt;
    const lines: string[] = [];
    const errors: string[] = [];
    const usage = zeroUsage();
    // 用 RunActionContext 当唯一账本：内部路由要的字段比 ActionRunState 多，
    // 记两份必然有一天对不上。落盘前再映射成 ActionRunState。
    const records = actions.map(actionContextOf);
    const context: RunContext = {
      runId,
      agentId: agent.id,
      agentIo: agent.io,
      // 猫这一层只有数据权限：ai / outbox 属于具体动作，猫自己不该凭空拥有
      agentCapabilities: CapabilitySet.forData(agent.io),
      quota,
      ai: agent.ai,
      actions: records,
      currentIndex: null,
      usage,
      startedAt,
      chain,
      depth,
      parentRunId,
      trigger,
      input: options.input,
      authorizedTargets,
    };
    const token = this.runCtx ? randomBytes(16).toString('hex') : '';
    if (this.runCtx) this.runCtx.register(token, context);

    let input: unknown = options.input;
    let timedOut = false;
    let aborted = false;
    /** 运行结束后再调 hooks 一律忽略：超时的 action 可能晚一步回来，不能污染记录。 */
    let closed = false;

    for (let i = 0; i < actions.length; i += 1) {
      const action = actions[i]!;
      const record = records[i]!;
      context.currentIndex = i;
      record.status = 'running';
      record.startedAt = this.now().toISOString();

      const hooks: ActionRunHooks = {
        agentId: agent.id,
        runId,
        trigger,
        chain,
        depth,
        parentRunId,
        authorizedTargets,
        runToken: token,
        deadlineAt: deadline,
        timeoutSec: agent.limits.timeoutSec,
        memoryLimitBytes: quota.limits.maxMemoryBytes,
        action,
        get input() {
          return input;
        },
        log: (message: string) => {
          if (closed) return;
          lines.push(String(message ?? ''));
        },
        addUsage: (patch: RunUsage) => {
          if (closed) return;
          const prompt = Number(patch.prompt ?? 0);
          const completion = Number(patch.completion ?? 0);
          if (!Number.isFinite(prompt) || !Number.isFinite(completion)) return;
          usage.prompt += prompt;
          usage.completion += completion;
          record.usage.prompt += prompt;
          record.usage.completion += completion;
        },
        setState: (next: CatState) => {
          if (closed) return;
          this.transition(agent.id, next, { room: action.room });
        },
      };

      const handler = this.executor.resolve(action);
      try {
        // 内存配额放在最前面：超了就别再起下一步，onError 决定整班走不走下去。
        // 子进程执行器自己量、自己杀，这里再量内核 RSS 只会把别人的账算到它头上。
        if (this.executor.memoryQuota !== 'plugin') quota.assertMemory();
        if (!handler) {
          throw new Error(
            action.promptPath
              ? `action ${action.id} 只有提示词，判题所需的 AI 执行器未接入`
              : `action ${action.id} 没有可执行的脚本（script 为 null）`,
          );
        }
        const output = await this.withDeadline(handler(hooks), deadline);
        if (output === DEADLINE) {
          timedOut = true;
          record.status = 'failed';
          record.finishedAt = this.now().toISOString();
          record.error = quota.timeoutError().message;
          errors.push(`[action:${action.id}] ${record.error}`);
          lines.push(`[action:${action.id}] ${record.error}`);
          break;
        }

        // 与老仓 runActions 一致：过一遍 JSON 既清掉 undefined/函数，也顺便挡住超大输出
        const serialized = JSON.stringify(output ?? null);
        // 按 UTF-8 字节算，不是字符数：中文一步就能差三倍，RSS 抓回来的正是中文
        quota.assertOutput(Buffer.byteLength(serialized, 'utf8'));
        const normalized = output === undefined ? undefined : JSON.parse(serialized);

        record.status = 'success';
        record.finishedAt = this.now().toISOString();
        record.inputCount = countOf(input);
        record.outputCount = countOf(normalized);
        input = normalized;
        context.input = normalized;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        record.status = 'failed';
        record.finishedAt = this.now().toISOString();
        record.inputCount = countOf(input);
        record.outputCount = null;
        record.error = message;
        errors.push(`[action:${action.id}] ${message}`);
        lines.push(`[action:${action.id}] ${message}`);
        if (action.onError === 'stop') {
          aborted = true;
          break;
        }
      } finally {
        context.currentIndex = null;
      }
    }

    closed = true;
    const finishedAt = this.now().toISOString();
    const states: ActionRunState[] = records.map((record) => ({
      index: record.index,
      id: record.id,
      name: record.name,
      status: record.status,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      inputCount: record.inputCount,
      outputCount: record.outputCount,
      usage: { ...record.usage },
      error: record.error,
    }));
    const failedStates = states.filter((state) => state.status === 'failed');
    const status: RunStatus = timedOut
      ? 'timeout'
      : aborted
        ? 'failed'
        : failedStates.length > 0
          ? 'partial'
          : 'success';
    const exitCode = status === 'timeout' ? null : status === 'success' || status === 'partial' ? 0 : 1;
    const output = clipOutput(lines.join('\n'));
    const error = clipOutput(errors.join('\n'));
    const summary = lastMeaningfulLine(output) || lastMeaningfulLine(error) || '（无输出）';

    const result: RunResult = {
      runId,
      agentId: agent.id,
      trigger,
      status,
      exitCode,
      startedAt,
      finishedAt,
      summary,
      usage,
      actions: states,
      output,
      error,
      chain,
      depth,
      parentRunId,
    };

    // 运行结束就摘掉 token：不摘的话这张表等于把每次运行的上下文都留在内存里
    if (this.runCtx) this.runCtx.finish(token);

    await this.writeRunRecord(agent.id, result);

    this.logs?.record(
      'run.finished',
      {
        trigger,
        status,
        duration_ms: Date.parse(finishedAt) - Date.parse(startedAt),
        tokens: { prompt: usage.prompt, completion: usage.completion },
        failed_actions: failedStates.length,
        error: status === 'success' ? '' : summarizeFailure(error, summary),
      },
      {
        level: status === 'success' ? 'info' : status === 'partial' ? 'warn' : 'error',
        agent: agent.id,
        runId,
      },
    );

    if (status === 'success') {
      this.transition(agent.id, 'idle', { lastRunAt: finishedAt, consecutiveFailures: 0, room: 'living-room' });
    } else if (status === 'partial') {
      // 部分成功既不奖励也不惩罚：有一次失败的 action 值得看，但猫没病
      this.transition(agent.id, 'idle', { lastRunAt: finishedAt, room: 'living-room' });
    } else {
      const failures = previousState.consecutiveFailures + 1;
      const nextState: CatState = failures >= 3 ? 'sick' : 'idle';
      this.transition(agent.id, nextState, {
        lastRunAt: finishedAt,
        consecutiveFailures: failures,
        room: 'living-room',
      });
      if (nextState === 'sick' && previousState.state !== 'sick') {
        this.logs?.record('agent.sick', { consecutive_failures: failures }, { level: 'warn', agent: agent.id, runId });
        this.events?.emit('agent.sick', {
          agentId: agent.id,
          runId,
          consecutiveFailures: failures,
          chain,
        });
      }
      this.hub?.publish(
        'agent.error',
        { agentId: agent.id, runId, status, error: error.slice(-2000) },
        { adminOnly: true },
      );
    }

    this.hub?.publish('agent.finished', { agentId: agent.id, runId, status, actions: states });

    return result;
  }

  setState(agentId: string, state: CatState): void {
    this.transition(agentId, state);
  }

  /** 最近一次运行。读的是 `data/runs` 里最新文件名，按 id 排序即可（id 前缀是日期）。 */
  async lastRun(agentId: string): Promise<LastRun | null> {
    const dir = runsDir(this.paths, agentId);
    let files: string[] = [];
    try {
      files = (await readdir(dir))
        .filter((name) => name.endsWith('.md'))
        .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    } catch {
      return null;
    }

    const first = files[0];
    if (!first) return null;

    const doc = await readMd(path.join(dir, first));
    const lines = meaningfulLines(doc.body);
    const rawActions = Array.isArray(doc.data.actions) ? (doc.data.actions as Array<Record<string, unknown>>) : [];

    return {
      runId: String(doc.data.run_id ?? ''),
      status: String(doc.data.status ?? ''),
      trigger: String(doc.data.trigger ?? ''),
      started_at: String(doc.data.started_at ?? ''),
      finished_at: String(doc.data.finished_at ?? ''),
      // 正文第一行是「## 摘要」标题，第二行才是摘要本身
      summary: lines[1] ?? '',
      chain: Array.isArray(doc.data.chain)
        ? (doc.data.chain as unknown[]).filter((value): value is string => typeof value === 'string')
        : [],
      depth: Number(doc.data.depth ?? 0),
      parentRunId: doc.data.parent_run ? String(doc.data.parent_run) : null,
      actions: rawActions.map((action, index) => ({
        index,
        id: String(action.id ?? ''),
        name: String(action.name ?? ''),
        status: action.status as ActionRunState['status'],
        startedAt: action.started_at ? String(action.started_at) : undefined,
        finishedAt: action.finished_at ? String(action.finished_at) : undefined,
        inputCount:
          action.input_count === undefined || action.input_count === null ? null : Number(action.input_count),
        outputCount:
          action.output_count === undefined || action.output_count === null ? null : Number(action.output_count),
        usage: {
          prompt: Number((action.tokens as { prompt?: unknown } | undefined)?.prompt ?? 0),
          completion: Number((action.tokens as { completion?: unknown } | undefined)?.completion ?? 0),
        },
        error: action.error ? String(action.error) : undefined,
      })),
    };
  }

  private async writeRunRecord(agentId: string, result: RunResult): Promise<void> {
    const file = path.join(runsDir(this.paths, agentId), `${result.runId}.md`);
    // 正文形状照旧：`lastRun()` 与老仓的运行记录页都按「第二行是摘要」取值
    const body = `## 摘要\n${result.summary}\n\n## 标准输出\n\`\`\`\n${result.output}\n\`\`\`\n`;
    await writeMd(
      file,
      {
        schema: 3,
        run_id: result.runId,
        agent: result.agentId,
        trigger: result.trigger,
        status: result.status,
        exit_code: result.exitCode,
        started_at: result.startedAt,
        finished_at: result.finishedAt,
        chain: result.chain,
        depth: result.depth,
        parent_run: result.parentRunId,
        tokens: { prompt: result.usage.prompt, completion: result.usage.completion },
        actions: result.actions.map((action) => ({
          id: action.id,
          name: action.name,
          status: action.status,
          started_at: action.startedAt ?? null,
          finished_at: action.finishedAt ?? null,
          input_count: action.inputCount,
          output_count: action.outputCount,
          tokens: action.usage,
          error: action.error ?? null,
        })),
        error: result.status === 'success' ? null : result.error.slice(-1000) || null,
      },
      body,
    );
  }

  /**
   * 超时判负。
   *
   * 这里只负责**记状态**：`Promise` 已经跑起来的 IO 撤不回来，所以超时后要
   * `closed = true` 把它的 hooks 全部静音，否则它晚一步写进来的行会落到下一份记录里。
   * **真终止**由执行器做：它拿到同样的 `deadlineAt`，到点 kill 子进程
   * （P1–P3 做不到这件事，那时「超时」只是一句判词）。
   */
  private withDeadline<T>(work: Promise<T> | T, deadline: number): Promise<T | typeof DEADLINE> {
    const remaining = deadline - this.now().getTime();
    if (remaining <= 0) return Promise.resolve(DEADLINE);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(DEADLINE), remaining);
      timer.unref?.();
      Promise.resolve(work).then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }
}
