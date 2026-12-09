import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '../../../packages/core/src/events/bus.ts';

describe('EventBus', () => {
  it('按名称分发，取消订阅后不再收到', () => {
    const bus = new EventBus();
    const handler = vi.fn();
    const off = bus.on('agent.sick', handler);
    bus.emit('agent.sick', { agentId: 'a' });
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'agent.sick', payload: { agentId: 'a' } }),
    );
    off();
    expect(bus.listenerCount('agent.sick')).toBe(0);
    bus.emit('agent.sick', { agentId: 'b' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('单个订阅者抛错不影响其他订阅者', () => {
    const bus = new EventBus();
    const second = vi.fn();
    bus.on('x', () => {
      throw new Error('boom');
    });
    bus.on('x', second);
    bus.emit('x');
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('订阅者在回调里退订不会打乱本次派发', () => {
    const bus = new EventBus();
    const seen: string[] = [];
    const off = bus.on('x', () => {
      seen.push('first');
      off();
    });
    bus.on('x', () => seen.push('second'));
    bus.emit('x');
    expect(seen).toEqual(['first', 'second']);
    bus.emit('x');
    expect(seen).toEqual(['first', 'second', 'second']);
  });

  it('没有订阅者时 emit 是空操作，事件带时间戳', () => {
    const bus = new EventBus();
    expect(() => bus.emit('nobody')).not.toThrow();
    const handler = vi.fn();
    bus.on('x', handler);
    bus.emit('x', { a: 1 });
    expect(handler.mock.calls[0]![0].at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});
