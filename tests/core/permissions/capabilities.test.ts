import { describe, expect, it } from 'vitest';
import { PermissionSet, parsePermission } from '../../../packages/sdk/src/permissions.ts';
import {
  CapabilitySet,
  assertAiCall,
  assertDataRead,
  assertDataWrite,
  assertOutbox,
  PermissionError,
  actorOf,
} from '../../../packages/core/src/permissions/capabilities.ts';

/**
 * P3 的第一道验收：**权限串能被正确解析与匹配**。
 *
 * 这一层的错法都很隐蔽——`news-*` 少写一个 `*` 就变成精确匹配、写侧不支持通配
 * 就会出现「读放行、写拒绝」的不对称。所以这里逐条钉死，而不是只测「能跑」。
 */
describe('权限串解析', () => {
  it('五种能力都能解析', () => {
    expect(parsePermission('data:read:news-*')).toMatchObject({ type: 'data:read', pattern: 'news-*' });
    expect(parsePermission('data:write:digest')).toMatchObject({ type: 'data:write', pattern: 'digest' });
    expect(parsePermission('ai:call')).toMatchObject({ type: 'ai:call' });
    expect(parsePermission('net:https://api.example.com')).toMatchObject({
      type: 'net',
      url: 'https://api.example.com',
    });
    expect(parsePermission('secret:push-key')).toMatchObject({ type: 'secret', name: 'push-key' });
    expect(parsePermission('outbox:deliver')).toMatchObject({ type: 'outbox', action: 'deliver' });
  });

  it('拼错的串一律解析成 null，不猜', () => {
    for (const bad of ['', '  ', 'ai', 'ai:call:x', 'data:news', 'data:read:', 'data:foo:x', 'outbox:send', 'outbox']) {
      expect(parsePermission(bad), bad).toBeNull();
    }
    expect(PermissionSet.unknown(['ai:call', 'outbox:send'])).toEqual(['outbox:send']);
  });

  it('读与写都支持通配（写侧只认精确名是最容易出的不对称）', () => {
    const set = new PermissionSet(['data:read:news-*', 'data:write:digest-*']);
    expect(set.canReadData('news-raw')).toBe(true);
    expect(set.canReadData('news-invest')).toBe(true);
    expect(set.canReadData('invest-news')).toBe(false);
    expect(set.canWriteData('digest-daily')).toBe(true);
    expect(set.canWriteData('digest')).toBe(false);
  });

  it('通配可以出现在中间，`*` 单独写等于全放行', () => {
    const set = new PermissionSet(['data:read:news-*-daily', 'data:write:*']);
    expect(set.canReadData('news-2026-daily')).toBe(true);
    expect(set.canReadData('news-daily')).toBe(false);
    expect(set.canWriteData('anything')).toBe(true);
    expect(set.canWriteData('')).toBe(true);
    // 正则元字符必须被转义，不能把 `news.` 当成「news 加任意字符」
    expect(new PermissionSet(['data:read:news.']).canReadData('newsX')).toBe(false);
  });

  it('net 按前缀匹配：只给 https 就不许 http', () => {
    const set = new PermissionSet(['net:https://api.example.com']);
    expect(set.canReach('https://api.example.com/v1/chat')).toBe(true);
    expect(set.canReach('http://api.example.com/v1/chat')).toBe(false);
    expect(set.canReach('https://evil.example.com')).toBe(false);
  });
});

describe('CapabilitySet 的两种来源', () => {
  it('数据权限来自展开后的 io，ai/outbox 来自清单', () => {
    const caps = CapabilitySet.from({
      io: { read: ['news-raw'], write: ['news-invest'] },
      permissions: ['ai:call', 'outbox:write'],
    });
    expect(caps.canReadData('news-raw')).toBe(true);
    expect(caps.canWriteData('news-invest')).toBe(true);
    expect(caps.canWriteData('news-raw')).toBe(false);
    expect(caps.canCallAi()).toBe(true);
    expect(caps.canOutbox('write')).toBe(true);
    expect(caps.canOutbox('deliver')).toBe(false);
  });

  it('清单里的 data 串是模板，运行时不当权限用', () => {
    // 模板展开不了就永远对不上真实频道——用它判只会得到「全部拒绝」
    const caps = CapabilitySet.from({
      io: { read: [], write: ['invest-position'] },
      permissions: ['data:write:{{channelPrefix}}-invest'],
    });
    expect(caps.canWriteData('invest-position')).toBe(true);
  });

  it('没有清单 = 内核信任的老插件，放行但可识别', () => {
    const caps = CapabilitySet.from({ io: { read: [], write: [] } });
    expect(caps.trusted).toBe(true);
    expect(caps.canReadData('any-channel')).toBe(true);
    expect(caps.canCallAi()).toBe(true);
  });

  it('只给 io 的调用方拿不到 ai / outbox（老代码不该顺手多出权限）', () => {
    const actor = actorOf({ agentId: 'old-cat', io: { read: ['a'], write: ['a'] } });
    expect(actor.capabilities.canWriteData('a')).toBe(true);
    expect(actor.capabilities.canCallAi()).toBe(false);
    expect(actor.capabilities.canOutbox('write')).toBe(false);
    // 传了 CapabilitySet 就原样用，不再从 io 推
    const caps = CapabilitySet.from({ io: { read: [], write: [] }, permissions: ['ai:call'] });
    expect(actorOf({ agentId: 'x', capabilities: caps }).capabilities).toBe(caps);
  });
});

describe('三个断言是唯一的抛错入口', () => {
  const caps = CapabilitySet.from({
    io: { read: ['news-raw'], write: ['news-invest'] },
    permissions: ['ai:call', 'outbox:read'],
  });
  const actor = { agentId: 'news-editor', capabilities: caps };

  it('拒绝时带能力名与目标，便于 403 与日志说清楚', () => {
    let error: unknown;
    try {
      assertDataWrite(actor, 'news-raw');
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(PermissionError);
    expect(error).toMatchObject({ capability: 'data:write', target: 'news-raw', code: 'forbidden', statusCode: 403 });
    expect((error as Error).message).toContain('news-editor');
  });

  it('允许时不抛错', () => {
    expect(() => assertDataRead(actor, 'news-raw')).not.toThrow();
    expect(() => assertDataWrite(actor, 'news-invest')).not.toThrow();
    expect(() => assertAiCall(actor)).not.toThrow();
    expect(() => assertOutbox(actor, 'read', 'daily-1')).not.toThrow();
  });

  it('缺 ai:call / outbox:deliver 时分别拒绝', () => {
    expect(() => assertAiCall(actorOf({ agentId: 'x', io: { read: ['a'], write: [] } }))).toThrow(PermissionError);
    expect(() => assertOutbox(actor, 'deliver', 'daily-1')).toThrow(/outbox:deliver/);
  });
});
