// web/live-map.js 的类型声明：浏览器里直接跑 JS，测试与 tsc 需要这层壳。

export type CatStateName =
  | 'idle'
  | 'queued'
  | 'walking'
  | 'thinking'
  | 'working'
  | 'transferring'
  | 'sick'
  | 'sleeping';

export interface AgentLike {
  id: string;
  cat?: {
    name?: string;
    role?: string;
    breed?: string;
    palette?: { coat?: string; accent?: string };
  };
}

export interface RuntimeLike {
  state?: string;
  room?: string;
  lastRunAt?: string | null;
  consecutiveFailures?: number;
}

export interface AgentCopy {
  duty: string;
  greeting: string;
  intro: string;
  output: string;
  health: { state: 'ok' | 'warn'; label: string; line: string };
}

/** 名册里的静态条目（roster.js）：后端只存 name/role/breed，自我介绍来自 web/cat-copy.js。 */
export interface CatProfile {
  id: string;
  name: string;
  role: string;
  breed: string;
  room: string;
  tint: string;
  portrait: string;
  greeting: string;
  intro: string;
}

export declare const STATE_CLIP: Record<CatStateName, string>;
export declare const STATIONARY_STATES: Set<string>;
export declare const ROOM_CODE: Record<string, string>;
export declare const ROOM_LABEL: Record<string, string>;
export declare const STATE_LABEL: Record<string, string>;

export declare function clipFor(state: string): string;
export declare function isStationary(state: string): boolean;
export declare function roomCodeFor(room: string | undefined): string;
export declare function describeAgent(agent: AgentLike, runtime?: RuntimeLike | null, profile?: CatProfile): AgentCopy;
