import { describe, expect, it } from 'vitest';
import { SseHub } from '../../../packages/core/src/sse/hub.js';

type Event = { type: string; at: string; data: Record<string, unknown> };

function recorder(role: 'admin' | 'member') {
  const received: Event[] = [];
  return { client: { userId: 'u', role, send: (event: Event) => received.push(event) }, received };
}

describe('SseHub', () => {
  it('广播给所有连接，退订后不再收', () => {
    const hub = new SseHub();
    const a = recorder('admin');
    const b = recorder('member');
    const offA = hub.add(a.client);
    hub.add(b.client);

    hub.publish('agent.state', { agentId: 'x' });
    expect(a.received).toHaveLength(1);
    expect(b.received).toHaveLength(1);
    expect(a.received[0]).toMatchObject({ type: 'agent.state', data: { agentId: 'x' } });

    offA();
    hub.publish('agent.state', { agentId: 'y' });
    expect(a.received).toHaveLength(1);
    expect(b.received).toHaveLength(2);
    expect(hub.size()).toBe(1);
  });

  it('adminOnly 的事件只发给管理员', () => {
    const hub = new SseHub();
    const admin = recorder('admin');
    const member = recorder('member');
    hub.add(admin.client);
    hub.add(member.client);

    hub.publish('agent.error', { agentId: 'x' }, { adminOnly: true });

    expect(admin.received).toHaveLength(1);
    expect(member.received).toHaveLength(0);
  });

  it('发送抛错的连接当场剔除，不影响其他连接', () => {
    const hub = new SseHub();
    const healthy = recorder('member');
    hub.add({ userId: 'broken', role: 'member', send: () => { throw new Error('socket closed'); } });
    hub.add(healthy.client);

    hub.publish('data.changed', { channel: 'news' });

    expect(healthy.received).toHaveLength(1);
    expect(hub.size()).toBe(1);
  });

  it('没有连接时 publish 是空操作（不建对象、不抛错）', () => {
    const hub = new SseHub();
    expect(() => hub.publish('agent.state', {})).not.toThrow();
    expect(hub.size()).toBe(0);
  });
});
