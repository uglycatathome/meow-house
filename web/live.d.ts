// web/live.js 的类型声明：浏览器里直接跑 JS，测试与 tsc 需要这层壳。

export interface LiveCatConfig {
  id: string;
  name: string;
  role: string;
  tint: string;
  portrait: string;
  liveAgent: string;
  roomCode: string;
}

/** 场景侧提供的操作，index.html 里用闭包实现；测试里用假的。 */
export interface LiveBridge {
  createCat(cfg: LiveCatConfig): unknown | null;
  removeCat(cat: unknown): void;
  sendToRoom?(cat: unknown, code: string): void;
  setHold?(cat: unknown, clip: string | null): void;
  clearDemoCats?(): void;
  setStatus?(text: string, mode: 'live' | 'guest' | 'warn'): void;
  setViewer?(me: unknown): void;
}

export interface LiveSnapshot {
  agents?: Array<{ id: string; cat?: Record<string, unknown>; runtime?: Record<string, unknown> }>;
}

export interface LiveStateEvent {
  agentId?: string;
  state?: string;
  room?: string;
  lastRunAt?: string | null;
  consecutiveFailures?: number;
}

export interface VisibilityDocLike {
  visibilityState?: string;
  addEventListener(type: string, listener: () => void): void;
}

export interface LiveTimers {
  set(fn: () => void, ms: number): unknown;
  clear(id: unknown): void;
}

export interface LiveDeps {
  fetchMe?: () => Promise<{ ok: boolean; json(): Promise<unknown> }>;
  openStream?: () => {
    addEventListener(type: string, listener: (event: { data: string }) => void): void;
    close(): void;
  };
  doc?: VisibilityDocLike | null;
  timers?: LiveTimers;
}

export interface LiveStatusSnapshot {
  probed: 'live' | null;
  desired: boolean;
  connected: boolean;
  retries: number;
  everOpened: boolean;
}

/** 场景里真实存在的猫对象（index.html 的闭包造的），这里只描述用得上的字段。 */
export interface LiveCat {
  id: string;
  name: string;
  role: string;
  nameplate?: { textContent: string } | null;
}

export interface LiveHandle {
  /** 只有用户动作触发；命中缓存时不重复请求。 */
  probe(): Promise<'live' | 'guest'>;
  connect(): void;
  stop(): void;
  status(): LiveStatusSnapshot;
  /** 首屏已经建好的猫登记进来，快照到达时复用，不再新建。 */
  seed(cats: LiveCat[]): number;
  applySnapshot(payload: LiveSnapshot, options?: { replace?: boolean }): number;
  applyState(payload: LiveStateEvent): void;
  cats(): LiveCat[];
}

export declare function attachLive(bridge: LiveBridge, deps?: LiveDeps): LiveHandle;
