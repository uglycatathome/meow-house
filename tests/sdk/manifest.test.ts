import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PLUGIN_API_DEPRECATIONS,
  PLUGIN_API_VERSION,
  SUPPORTED_PLUGIN_API_VERSIONS,
  apiDeprecation,
  validateManifest,
} from '../../packages/sdk/src/manifest.ts';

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

  it('仍然接受 v1（弃用窗口没到点：登记表说 0.3.0 起才拒绝）', () => {
    const result = validateManifest({ ...validAgent, apiVersion: 1 });
    expect(result.ok).toBe(true);
    expect(apiDeprecation(1)?.removedIn).toBe('0.3.0');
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
      // 用当前版本，别让用例因为「v1 早就被拒」而假通过
      apiVersion: 2,
      version: '0.1.0',
      name: '电视面板',
      permissions: [],
    });
    expect(result.ok).toBe(false);
  });
});

/** 只比 major.minor.patch：登记表里不会出现 prerelease，多写不如少写。 */
function compareVersions(a: string, b: string): number {
  const parse = (value: string): number[] => value.split('.').map((part) => Number(part));
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < 3; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

/**
 * 弃用窗口**写死到版本号**，不靠「将来会」。
 *
 * 这里的三条断言合起来是一个棘轮：内核版本一升到 `removedIn`，第二条就会红，
 * 逼着下一个人把该版本从 `SUPPORTED_PLUGIN_API_VERSIONS` 里删掉；
 * 而在没到点之前，第一条保证「被接受但不是当前版」的那些版本都有登记
 * ——否则等于永久兼容，弃用窗口就又变成一句含糊话。
 */
describe('弃用窗口', () => {
  const kernelVersion = async (): Promise<string> => {
    // tests/sdk/manifest.test.ts → 仓根
    const raw = await readFile(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8');
    return (JSON.parse(raw) as { version: string }).version;
  };

  it('内核版本号能读出来（否则下面的比较都是空转）', async () => {
    expect(await kernelVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('每个「还接受、但不是当前版」的版本都必须有弃用登记', () => {
    for (const version of SUPPORTED_PLUGIN_API_VERSIONS) {
      if (version === PLUGIN_API_VERSION) continue;
      expect(apiDeprecation(version), `v${version} 仍被接受，却没有弃用登记（= 永久兼容）`).toBeTruthy();
    }
  });

  it('登记本身自洽：removedIn 晚于 since，且都要有迁移说明', () => {
    for (const deprecation of PLUGIN_API_DEPRECATIONS) {
      expect(compareVersions(deprecation.removedIn, deprecation.since)).toBeGreaterThan(0);
      expect(deprecation.reason.trim().length).toBeGreaterThan(0);
    }
  });

  it('到点必须翻：内核升到 removedIn，该版本就得从 SUPPORTED 里消失', async () => {
    const version = await kernelVersion();
    for (const deprecation of PLUGIN_API_DEPRECATIONS) {
      if (compareVersions(version, deprecation.removedIn) >= 0) {
        expect(
          SUPPORTED_PLUGIN_API_VERSIONS as readonly number[],
          `内核 ${version} 已到 ${deprecation.removedIn}：把 v${deprecation.version} 从 SUPPORTED_PLUGIN_API_VERSIONS 删掉`,
        ).not.toContain(deprecation.version);
      } else {
        // 没到点就提前删 = 单方面破约：已经装出去的插件会当场罢工
        expect(
          SUPPORTED_PLUGIN_API_VERSIONS as readonly number[],
          `内核 ${version} 还没到 ${deprecation.removedIn}，v${deprecation.version} 不能被提前拒绝`,
        ).toContain(deprecation.version);
        // 也还没开始劝升级：since 不该晚于当前版本
        expect(compareVersions(version, deprecation.since)).toBeGreaterThanOrEqual(0);
      }
    }
  });
});
