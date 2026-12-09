import type { IoPermission } from '../data/dataService.js';
import type { CatState, ResolvedAction, RoomId, RunUsage, TriggerType } from './types.js';

/** 运行中的单个 action（比 `ActionRunState` 多带参数与路径，内部接口要用）。 */
export interface RunActionContext {
  index: number;
  id: string;
  name: string;
  room: RoomId;
  params: Record<string, unknown>;
  io: IoPermission;
  ai: { provider: string; model: string; temperature: number; maxTokens?: number };
  onError: 'stop' | 'continue';
  promptPath: string | null;
  scriptPath: string | null;
  status: 'pending' | 'running' | 'success' | 'failed';
  inputCount: number | null;
  outputCount: number | null;
  usage: RunUsage;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

export interface RunContext {
  runId: string;
  agentId: string;
  agentIo: IoPermission;
  ai: { provider: string; model: string; temperature: number };
  actions: RunActionContext[];
  currentIndex: number | null;
  usage: RunUsage;
  startedAt: string;
  chain: string[];
  depth: number;
  parentRunId: string | null;
  trigger: TriggerType;
  input: unknown;
  authorizedTargets: string[];
}

export function actionContextOf(action: ResolvedAction): RunActionContext {
  return {
    index: action.index,
    id: action.id,
    name: action.name,
    room: action.room,
    params: action.params,
    io: action.io,
    ai: action.ai,
    onError: action.onError,
    promptPath: action.promptPath,
    scriptPath: action.scriptPath,
    status: 'pending',
    inputCount: null,
    outputCount: null,
    usage: { prompt: 0, completion: 0 },
  };
}

/**
 * run token → 运行上下文。
 *
 * 这张表的存在理由只有一条：**给插件进程用的临时通行证**。
 * 老仓每个动作跑在子进程里，只有 `MEOW_RUN_TOKEN`（一次性、只承载本次运行的权限），
 * 打 `/api/internal/*` 时靠它换回自己的 io / ai / 位置。
 *
 * P1 的动作是进程内跑的，走 `ActionRunHooks` 直接拿同样这些东西，不经过 HTTP；
 * 但运行器仍会把自己注册进来（`AgentRunner` 的 `runCtx` 选项），这样内部路由在
 * P4 换回子进程时不用改一行——现在就让它保持「有真上下文可解析」。
 */
export class RunContextStore {
  private readonly contexts = new Map<string, RunContext>();

  register(token: string, ctx: RunContext): void {
    this.contexts.set(token, ctx);
  }

  resolve(token: string): RunContext | undefined {
    return token ? this.contexts.get(token) : undefined;
  }

  current(token: string): RunActionContext | undefined {
    const ctx = this.contexts.get(token);
    if (!ctx || ctx.currentIndex === null) return undefined;
    return ctx.actions[ctx.currentIndex];
  }

  startAction(token: string, index: number): RunActionContext | undefined {
    const ctx = this.contexts.get(token);
    const action = ctx?.actions[index];
    if (!ctx || !action) return undefined;
    ctx.currentIndex = index;
    action.status = 'running';
    action.startedAt = new Date().toISOString();
    return action;
  }

  endAction(
    token: string,
    index: number,
    result: { status: 'success' | 'failed'; inputCount?: number | null; outputCount?: number | null; error?: string },
  ): RunActionContext | undefined {
    const ctx = this.contexts.get(token);
    const action = ctx?.actions[index];
    if (!ctx || !action) return undefined;
    action.status = result.status;
    action.finishedAt = new Date().toISOString();
    action.inputCount = result.inputCount ?? null;
    action.outputCount = result.outputCount ?? null;
    action.error = result.error;
    ctx.currentIndex = null;
    return action;
  }

  addUsage(token: string, usage: RunUsage): void {
    const ctx = this.contexts.get(token);
    if (!ctx) return;
    ctx.usage.prompt += usage.prompt;
    ctx.usage.completion += usage.completion;
    const action = ctx.currentIndex === null ? undefined : ctx.actions[ctx.currentIndex];
    if (action) {
      action.usage.prompt += usage.prompt;
      action.usage.completion += usage.completion;
    }
  }

  /** 运行结束必须调用：不摘掉的话 token 表会一直长，等于把每次运行的上下文都留在内存里。 */
  finish(token: string): RunUsage | undefined {
    const ctx = this.contexts.get(token);
    this.contexts.delete(token);
    return ctx?.usage;
  }

  /** 当前登记在册的运行数，给排障与测试用。 */
  size(): number {
    return this.contexts.size;
  }
}

export type { CatState };
