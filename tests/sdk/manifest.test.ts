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

  it('拒绝错误的 apiVersion', () => {
    const result = validateManifest({ ...validAgent, apiVersion: 2 });
    expect(result.ok).toBe(false);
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
