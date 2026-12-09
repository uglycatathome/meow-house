import type { AgentRuntimeState, CatState, RoomId } from './types.js';

/**
 * 每只猫「现在在哪、什么状态」的内存真值。
 *
 * 刻意不落盘：状态是给 3D 小屋看的**当场**表情，重启后回到 idle 才是对的
 * （重启前是 sick，重启后还 sick 会让人以为刚又挂了）。要查病史去看 `data/runs`。
 */

const DEFAULT_ROOM: Record<CatState, RoomId> = {
  idle: 'living-room',
  queued: 'living-room',
  walking: 'living-room',
  thinking: 'news-house',
  working: 'news-house',
  transferring: 'data-house',
  sick: 'living-room',
  sleeping: 'kitchen',
};

const INITIAL: AgentRuntimeState = {
  state: 'idle',
  room: 'living-room',
  lastRunAt: null,
  consecutiveFailures: 0,
};

export class AgentStateStore {
  private readonly states = new Map<string, AgentRuntimeState>();

  /** 启动装配时按名册建一遍，之后的 get 才有稳定对象。 */
  ensure(ids: string[]): void {
    for (const id of ids) {
      if (!this.states.has(id)) this.states.set(id, { ...INITIAL });
    }
  }

  /** 没见过的猫返回初始状态而不是 undefined：路由层少一次判空。 */
  get(id: string): AgentRuntimeState {
    return this.states.get(id) ?? { ...INITIAL };
  }

  set(id: string, state: CatState, patch: Partial<AgentRuntimeState> = {}): AgentRuntimeState {
    const current = this.get(id);
    const next: AgentRuntimeState = {
      ...current,
      ...patch,
      state,
      // 显式给了房间就用给的（transferring 会在房间之间走动），否则按状态取默认房间
      room: patch.room ?? DEFAULT_ROOM[state],
    };
    this.states.set(id, next);
    return next;
  }
}
