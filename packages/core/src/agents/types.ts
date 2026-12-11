/**
 * 调度域的类型：猫的状态、agent 定义（`agent.md` v3）、action 定义（`action.md` v1）、
 * 运行记录（`data/runs`，schema 3）。
 *
 * 为什么不并进 `types.ts`：那个文件是「数据格式 schema 1」的对外契约，字段名与老仓
 * `data/` 逐字对齐；这里装的是老仓的**运行时形状**，P2 会按插件协议再包一层。
 * 混在一起会让插件作者误以为 `cat.palette` 之类也是要长期兼容的接口。
 *
 * 字段名一律照老仓（`agent.md`、`data/runs/*.md` 里就是这些），改名等于让老数据读不出来。
 */

import type { SceneRoom } from '@meow-house/sdk';

import type { CapabilitySet } from '../permissions/capabilities.js';

/** 猫的状态（3D 小屋与 `/api/agents` 都按它画）。 */
export type CatState =
  | 'idle'
  | 'queued'
  | 'walking'
  | 'thinking'
  | 'working'
  | 'transferring'
  | 'sick'
  | 'sleeping';

/** 房间 id，与 `web/` 里的房间名一致，别改名。 */
export type RoomId =
  | 'living-room'
  | 'kitchen'
  | 'news-house'
  | 'data-house'
  | 'training-house'
  | 'config-house';

/**
 * 触发来源。`catchup` 是「到点了但 cron 没跑，兜底补一次」——
 * 它必须按计划时间发信（与 `manual` 相反），否则补跑会把还没到点的周报一起发出去。
 */
export type TriggerType = 'cron' | 'event' | 'manual' | 'agent' | 'catchup';

/** action 失败后这一步怎么办：停整只猫，还是记下来继续下一步。 */
export type ActionOnError = 'stop' | 'continue';

/** `reference` 用共享库里的 action；`copy` 用猫目录下的私有副本（可被医生猫改）。 */
export type ActionMode = 'reference' | 'copy';

export type ActionParamType = 'string' | 'number' | 'boolean' | 'channel' | 'sources' | 'select';

export interface ActionParam {
  key: string;
  label: string;
  type: ActionParamType;
  required?: boolean;
  default?: unknown;
  options?: string[];
}

export interface ActionAiDefaults {
  model?: string;
  temperature?: number;
  maxTokens?: number;
}

/** `actions/<id>/action.md` 的正文（schema 1）。 */
export interface ActionMeta {
  schema: 1;
  id: string;
  name: string;
  description?: string;
  room: RoomId;
  params: ActionParam[];
  io: { read: string[]; write: string[] };
  ai: ActionAiDefaults | null;
  onError: ActionOnError;
  /** 相对 action 目录的脚本入口；与 `prompt` 至少有一个。 */
  script: string | null;
  prompt: string | null;
}

export interface CatMeta {
  name: string;
  role: string;
  breed: string;
  palette: { coat: string; accent: string };
}

export interface AgentTrigger {
  cron?: string;
  event?: string;
  manual?: boolean;
}

export interface ActionInstance {
  id: string;
  mode: ActionMode;
  params: Record<string, unknown>;
  ai?: { provider?: string; model?: string; temperature?: number; maxTokens?: number };
}

/**
 * 猫的定义（`agents/<id>/agent.md`，schema 3）。
 *
 * `limits.maxConcurrent` 目前不生效：同一只猫的班次本来就串行排队（见 Scheduler.enqueue），
 * 1 是唯一合理的取值。留着字段是为了老配置原样加载。
 */
export interface AgentMetaV3 {
  schema: 3;
  id: string;
  cat: CatMeta;
  triggers: AgentTrigger[];
  limits: {
    timeoutSec: number;
    retries: number;
    maxConcurrent: number;
    misfire: 'skip' | 'run_once';
    /** 四类配额中可选的三项；缺省表示沿用默认（token 不限 / 输出 8MB / 内存不限）。 */
    maxTokens?: number;
    maxOutputBytes?: number;
    maxMemoryBytes?: number;
  };
  ai: { provider: string; model: string; temperature: number };
  io: { read: string[]; write: string[] };
  actions: ActionInstance[];
  /** 3D 小屋里的自我介绍；缺省按 `agent.md` 的 role 与默认房间生成 */
  copy?: { room?: SceneRoom; greeting?: string; intro?: string };
  capabilities?: {
    inspectAgents?: string[];
    triggerAgents?: string[];
    proposeChanges?: string[];
  };
  locale?: string;
}

/**
 * 解析完的 action：参数已填、占位符已替换、路径已算成绝对路径。
 * 运行器只认这个形状，不再碰 `action.md`。
 */
export interface ResolvedAction {
  index: number;
  id: string;
  name: string;
  room: RoomId;
  params: Record<string, unknown>;
  io: { read: string[]; write: string[] };
  /**
   * 本次动作的权限（数据按已展开的 io，其余按清单）。
   * 运行器把它带进 `RunContext`，内部路由与服务层都只认这一份。
   */
  capabilities: CapabilitySet;
  ai: { provider: string; model: string; temperature: number; maxTokens?: number };
  onError: ActionOnError;
  scriptPath: string | null;
  promptPath: string | null;
}

/** 一次运行里单个 action 的结局（也写进 `data/runs/*.md` 的 `actions`）。 */
export interface ActionRunState {
  index: number;
  id: string;
  name: string;
  status: 'pending' | 'running' | 'success' | 'failed';
  startedAt?: string;
  finishedAt?: string;
  inputCount: number | null;
  outputCount: number | null;
  usage: RunUsage;
  error?: string;
}

export interface RunUsage {
  prompt: number;
  completion: number;
}

/**
 * `denied` 由路由层的权限校验产出（P3），运行器本身不制造它；
 * 先留在联合类型里，是为了 `data/runs` 里既有的记录能被读回。
 */
export type RunStatus = 'success' | 'partial' | 'failed' | 'timeout' | 'denied';

export interface AgentRuntimeState {
  state: CatState;
  room: RoomId;
  lastRunAt: string | null;
  consecutiveFailures: number;
}
