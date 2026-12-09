import { describe, expect, it } from 'vitest';
import { AgentStateStore } from '../../../packages/core/src/agents/state.ts';

describe('AgentStateStore', () => {
  it('ensure 之后默认 idle、客厅、没跑过、零连败', () => {
    const store = new AgentStateStore();
    store.ensure(['a']);
    expect(store.get('a')).toEqual({
      state: 'idle',
      room: 'living-room',
      lastRunAt: null,
      consecutiveFailures: 0,
    });
  });

  it('没见过的猫返回初始状态而不是 undefined', () => {
    expect(new AgentStateStore().get('never-seen').state).toBe('idle');
  });

  it('状态决定默认房间，thinking 去新闻屋、sleeping 去厨房', () => {
    const store = new AgentStateStore();
    expect(store.set('a', 'thinking').room).toBe('news-house');
    expect(store.set('a', 'sleeping').room).toBe('kitchen');
  });

  it('显式给的 patch 不被默认房间覆盖', () => {
    const store = new AgentStateStore();
    const next = store.set('a', 'transferring', { room: 'config-house', consecutiveFailures: 2 });
    expect(next.room).toBe('config-house');
    expect(next.consecutiveFailures).toBe(2);
  });
});
