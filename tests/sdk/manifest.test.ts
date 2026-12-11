import { describe, expect, it } from 'vitest';
import { validateManifest } from '../../packages/sdk/src/manifest.ts';

/**
 * 清单校验是插件协议的入口：内核与作者本地调用同一个函数。
 * 这里直接 import 叶子文件（而不是 '@meow-house/sdk'），因为 NodeNext 风格写的
 * `./manifest.js` 说明符需要 tsx 才能解析，vitest 侧暂不加插件。
 * 等 P2 引入统一别名时改为包名导入。
 */

const validAgent = {
  id: 'tabby',
  kind: 'agent',
  apiVersion: 1,
  version: '0.1.0',
  name: '虎斑猫',
  breed: 'tabby',
  cron: '0 30 7 * * *',
  permissions: ['data:read:news-*', 'ai:call'],
};

describe('validateManifest', () => {
  it('接受合法的 agent 清单', () => {
    const result = validateManifest(validAgent);
    expect(result.ok).toBe(true);
  });

  it('接受不带品种的 action 清单', () => {
    const result = validateManifest({
      id: 'rss-fetch',
      kind: 'action',
      apiVersion: 1,
      version: '0.1.0',
      name: '抓 RSS',
      permissions: ['net:https://example.com'],
    });
    expect(result.ok).toBe(true);
  });

  it('拒绝缺少品种的 agent', () => {
    const { breed, ...rest } = validAgent;
    const result = validateManifest(rest);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((issue) => issue.field === 'breed')).toBe(true);
    }
  });

  it('拒绝非 agent 声明品种', () => {
    const result = validateManifest({
      id: 'rss-fetch',
      kind: 'action',
      apiVersion: 1,
      version: '0.1.0',
      name: '抓 RSS',
      breed: 'tabby',
      permissions: [],
    });
    expect(result.ok).toBe(false);
  });

  it('接受当前协议版本 v2', () => {
    const result = validateManifest({ ...validAgent, apiVersion: 2 });
    expect(result.ok).toBe(true);
  });

  it('仍然接受 v1（弃用窗口：已装出去的插件不能因为内核升版就罢工）', () => {
    const result = validateManifest({ ...validAgent, apiVersion: 1 });
    expect(result.ok).toBe(true);
  });

  it('拒绝不认识的 apiVersion', () => {
    const result = validateManifest({ ...validAgent, apiVersion: 3 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.some((issue) => issue.field === 'apiVersion')).toBe(true);
  });

  it('v2 的猫可以自带台词，房间代号必须是场景里的那几个', () => {
    const ok = validateManifest({
      ...validAgent,
      apiVersion: 2,
      copy: { room: 'K', greeting: '在煮咖啡。', intro: '我是厨房里的那只。' },
    });
    expect(ok.ok).toBe(true);

    const badRoom = validateManifest({ ...validAgent, apiVersion: 2, copy: { room: 'Z' } });
    expect(badRoom.ok).toBe(false);
    if (!badRoom.ok) expect(badRoom.issues.some((issue) => issue.field === 'copy.room')).toBe(true);

    const unknownKey = validateManifest({ ...validAgent, apiVersion: 2, copy: { shout: '喵' } });
    expect(unknownKey.ok).toBe(false);
  });

  it('v1 不能写 copy（那时候台词只能由房主写）', () => {
    const result = validateManifest({ ...validAgent, apiVersion: 1, copy: { greeting: '喵' } });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.some((issue) => issue.field === 'copy')).toBe(true);
  });

  it('copy 只属于猫，动作写 copy 是类别混乱', () => {
    const result = validateManifest({
      id: 'rss-fetch',
      kind: 'action',
      apiVersion: 2,
      version: '0.1.0',
      name: '抓 RSS',
      permissions: [],
      copy: { greeting: '喵' },
    });
    expect(result.ok).toBe(false);
  });

  it('立绘只认固定文件名 portrait.webp（首页按扩展名取 MIME）', () => {
    const ok = validateManifest({ ...validAgent, apiVersion: 2, portrait: 'portrait.webp' });
    expect(ok.ok).toBe(true);

    const renamed = validateManifest({ ...validAgent, apiVersion: 2, portrait: 'assets/cat.png' });
    expect(renamed.ok).toBe(false);
  });

  it('拒绝非 kebab-case 的 id', () => {
    const result = validateManifest({ ...validAgent, id: 'Tabby_Cat' });
    expect(result.ok).toBe(false);
  });

  it('拒绝 panel 缺少 panel 路径', () => {
    const result = validateManifest({
      id: 'tv-panel',
      kind: 'panel',
      apiVersion: 1,
      version: '0.1.0',
      name: '电视面板',
      permissions: [],
    });
    expect(result.ok).toBe(false);
  });
});
