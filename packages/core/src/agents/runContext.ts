import type { IoPermission } from '../data/dataService.js';
import type { CapabilitySet } from '../permissions/capabilities.js';
import type { RunQuota } from './quota.js';
import type { CatState, ResolvedAction, RoomId, RunUsage, TriggerType } from './types.js';

/** 运行中的单个 action（比 `ActionRunState` 多带参数与路径，内部接口要用）。 */
export interface RunActionContext {
  index: number;
  id: string;
  name: string;
  room: RoomId;
  params: Record<string, unknown>;
  io: IoPermission;
  /** 这个动作的权限：数据按 io（已展开），ai/net/outbox 按清单。 */
  capabilities: CapabilitySet;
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
  /** 猫这一层的权限（没有清单的猫 = 内核信任）。动作缺省时内部路由回退到它。 */
  agentCapabilities: CapabilitySet;
  /** 本次运行的四类配额；内部 AI 路由在发请求前用它判 token 预算。 */
  quota: RunQuota;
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
  /** 这次运行已经读过哪些密钥（`secret.read` 审计只记「第一次」，见 markSecretRead）。 */
  secretsRead?: Set<string>;
}

export function actionContextOf(action: ResolvedAction): RunActionContext {
  return {
    index: action.index,
    id: action.id,
    name: action.name,
    room: action.room,
    params: action.params,
    io: action.io,
    capabilities: action.capabilities,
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
 * P1–P3 的动作是进程内跑的，走 `ActionRunHooks` 直接拿同样这些东西，不经过 HTTP；
 * P4 之后动作又回到了子进程，但**票不下发**：子进程只发「我要调 /data」，
 * 由宿主把这张表里的 token 贴上去。于是它仍然是「一次性、只承载本次运行」的那张票，
 * 只是不在插件进程手里——跑飞的插件既写不进日志，也伪造不了别的运行的身份。
 */
export class RunContextStore {
  private readonly contexts = new Map<string, RunContext>();

  register(token: string, ctx: RunContext): void {
    this.contexts.set(token, ctx);
  }

  resolve(token: string): RunContext | undefined {
    return token ? this.contexts.get(token) : undefined;
  }

  /**
   * 当前这一步的 actor（服务层要的「谁在做事」）。
   * 没有正在执行的动作时回退到猫那一层：内部路由在动作之间被调用（极少）也不至于失权。
   */
  actor(token: string): { agentId: string; capabilities: CapabilitySet } | undefined {
    const ctx = this.contexts.get(token);
    if (!ctx) return undefined;
    const action = ctx.currentIndex === null ? undefined : ctx.actions[ctx.currentIndex];
    return { agentId: ctx.agentId, capabilities: action?.capabilities ?? ctx.agentCapabilities };
  }

  quotaOf(token: string): RunQuota | undefined {
    return this.contexts.get(token)?.quota;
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

  /**
   * 记一条「这次运行读了这把密钥」。返回 true = 第一次读。
   *
   * 审计要答的是「这只插件这班碰过哪些钥匙」，不是「碰了几次」——
   * 动作在循环里读同一把钥匙时，逐次记只会把日志刷成一屏噪声，等于没有审计。
   */
  markSecretRead(token: string, name: string): boolean {
    const ctx = this.contexts.get(token);
    if (!ctx) return true;
    const seen = (ctx.secretsRead ??= new Set<string>());
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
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
