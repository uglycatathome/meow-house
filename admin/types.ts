export type Role = 'admin' | 'member';
export type Zone = 'inbox' | 'channels' | 'outbox' | 'sent' | 'archive';
export type RecordStatus = 'raw' | 'ready' | 'pending' | 'sending' | 'sent' | 'failed';
export type Retention = 'short' | 'normal' | 'forever';
export type CatState =
  | 'idle'
  | 'queued'
  | 'walking'
  | 'thinking'
  | 'working'
  | 'transferring'
  | 'sick'
  | 'sleeping';
export type ZoneArea = 'desk' | 'floor' | 'data-center' | 'bed';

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

export interface AgentMeta {
  schema: 1;
  id: string;
  cat: CatMeta;
  triggers: AgentTrigger[];
  ai: { provider: string; model: string; temperature: number };
  limits: {
    timeoutSec: number;
    retries: number;
    maxConcurrent: number;
    misfire: 'skip' | 'run_once';
  };
  io: { read: string[]; write: string[] };
  locale?: string;
}

export interface Delivery {
  deliverer: string;
  target: string;
  status: 'sent' | 'failed';
  at: string;
  error?: string | null;
}

export interface DataRecord {
  schema: 1;
  id: string;
  zone: Zone;
  channel: string;
  agent: string;
  created_at: string;
  status: RecordStatus;
  retention: Retention;
  priority?: 'urgent' | 'normal' | 'digest';
  deliver_at?: string | null;
  dedupe_key?: string | null;
  source_url?: string | null;
  tags: string[];
  supersedes?: string | null;
  deliveries: Delivery[];
  extra: Record<string, unknown>;
  body: string;
}

export interface AgentRuntimeState {
  state: CatState;
  room: RoomId;
  lastRunAt: string | null;
  consecutiveFailures: number;
}

export interface PublicAgent {
  id: string;
  cat: CatMeta;
  roleName: string;
  runtime: AgentRuntimeState;
  lastRun: {
    runId: string;
    status: string;
    started_at: string;
    finished_at: string;
    summary: string;
  } | null;
}

export type RoomId =
  | 'living-room'
  | 'kitchen'
  | 'news-house'
  | 'data-house'
  | 'training-house'
  | 'config-house';

export type ActionMode = 'reference' | 'copy';
export type ActionOnError = 'stop' | 'continue';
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
  script: string | null;
  prompt: string | null;
}

export interface ActionInstance {
  id: string;
  mode: ActionMode;
  params: Record<string, unknown>;
  ai?: { provider?: string; model?: string; temperature?: number; maxTokens?: number };
}

export interface Capabilities {
  inspectAgents?: string[];
  triggerAgents?: string[];
  proposeChanges?: string[];
}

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
  };
  ai: { provider: string; model: string; temperature: number };
  io: { read: string[]; write: string[] };
  actions: ActionInstance[];
  capabilities?: Capabilities;
  locale?: string;
}

export interface ResolvedAction {
  index: number;
  id: string;
  name: string;
  room: RoomId;
  params: Record<string, unknown>;
  io: { read: string[]; write: string[] };
  ai: { provider: string; model: string; temperature: number; maxTokens?: number };
  onError: ActionOnError;
  scriptPath: string | null;
  promptPath: string | null;
}

export interface ActionRunState {
  index: number;
  id: string;
  name: string;
  status: 'pending' | 'running' | 'success' | 'failed';
  startedAt?: string;
  finishedAt?: string;
  inputCount: number | null;
  outputCount: number | null;
  usage: { prompt: number; completion: number };
  error?: string;
}

/**
 * 触发来源。`catchup` 是「到点了但 cron 没跑，兜底补一次」——
 * 它必须按计划时间发信（和 manual 相反），否则补跑会把还没到点的周报一起发出去。
 */
export type TriggerType = 'cron' | 'event' | 'manual' | 'agent' | 'catchup';

export type ChangeStatus = 'proposed' | 'applied' | 'rejected' | 'failed' | 'rolled-back';
export type ChangeSource = 'auto' | 'butler';
export type ChangeScope = 'agent' | 'shared';

export interface ChangeFileEntry {
  path: string;
  before_hash: string;
  after_hash: string;
}

export interface ChangeVerification {
  run_id: string | null;
  status: string | null;
  at: string | null;
}

export interface ChangeRecord {
  schema: 1;
  scope: ChangeScope;
  id: string;
  actor: string;
  target: string;
  source: ChangeSource;
  status: ChangeStatus;
  created_at: string;
  reason: string;
  based_on_run: string | null;
  run_id: string | null;
  files: ChangeFileEntry[];
  reviewed_by: string | null;
  reviewed_at: string | null;
  note: string | null;
  verification: ChangeVerification;
}

// TODO(P1)：这份契约在移植内核 data API 时提升为 @meow-house/sdk 的 wire 类型，
// 届时 admin 改为 import { ... } from "@meow-house/sdk"。P0 暂放此处，避免引入未验证的包引用。
