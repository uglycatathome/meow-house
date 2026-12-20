import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PLUGIN_API_VERSION, parsePermission, validateManifest } from '../../packages/sdk/src/index.ts';
import { BREED_SLUGS, collectManifests, renderManifest } from '../../scripts/plugin-manifests.ts';

/**
 * 24 份清单（18 动作 + 6 只猫）的守门测试。验五件事：
 *
 * 1. **清单与定义一致**：磁盘上的 `plugin.json` 必须逐字等于从 `action.md` / `agent.md`
 *    派生出来的结果。改定义忘了跑生成器，这里就红——这是清单唯一会悄悄说谎的方式。
 * 2. **清单本身合法**：走 SDK 的 `validateManifest`（内核侧用的是同一个函数）。
 * 3. **权限字符串能被解析**：`data:write:{{channelPrefix}}-invest` 这类带模板的，
 *    也要过 `parsePermission`，否则 P3 做闸门时会静默丢权限。
 * 4. **品种唯一**：`breed` 是全屋唯一键，六只猫六个 slug，不许重复、不许漏登记。
 * 5. **不越界**：插件只能 import `node:`、`@meow-house/sdk` 与自己的相对文件。
 *    这是 P2 验收里「plugins/builtin 中不存在 import '@meow-house/core'」的落地检查。
 */

const ALLOWED_IMPORT = /^(node:|@meow-house\/sdk$|\.\.?\/)/;

describe('内置插件清单', () => {
  it('24 份都与定义文件派生结果一致（改定义要跑生成器）', async () => {
    const collected = await collectManifests();
    expect(collected.actions).toHaveLength(18);
    expect(collected.agents).toHaveLength(6);

    for (const item of [...collected.actions, ...collected.agents]) {
      const onDisk = await readFile(path.join(item.dir, 'plugin.json'), 'utf8');
      expect(onDisk, `${item.manifest.id} 的清单已过期，跑 npm run manifests`).toBe(
        renderManifest(item.manifest),
      );
    }
  });

  it('清单合法、id 唯一、kind 与协议版本正确', async () => {
    const collected = await collectManifests();
    const ids = new Set<string>();
    for (const item of collected.actions) {
      const checked = validateManifest(item.manifest);
      expect(checked.ok, `${item.manifest.id}: ${JSON.stringify(checked)}`).toBe(true);
      expect(item.manifest.kind).toBe('action');
      expect(item.manifest.apiVersion).toBe(PLUGIN_API_VERSION);
      expect(ids.has(item.manifest.id), `重复 id: ${item.manifest.id}`).toBe(false);
      ids.add(item.manifest.id);
    }
    for (const item of collected.agents) {
      const checked = validateManifest(item.manifest);
      expect(checked.ok, `${item.manifest.id}: ${JSON.stringify(checked)}`).toBe(true);
      expect(item.manifest.kind).toBe('agent');
      expect(ids.has(item.manifest.id), `动作与猫不能同名: ${item.manifest.id}`).toBe(false);
      ids.add(item.manifest.id);
    }
  });

  it('每一项权限都能被解析（含 {{参数}} 模板）', async () => {
    const collected = await collectManifests();
    for (const item of [...collected.actions, ...collected.agents]) {
      for (const raw of item.manifest.permissions) {
        expect(parsePermission(raw), `${item.manifest.id} 的权限无法解析: ${raw}`).not.toBeNull();
      }
    }
  });

  it('六只猫的品种 slug 唯一，且登记表与实际一一对应', async () => {
    const collected = await collectManifests();
    const breeds = collected.agents.map((item) => item.manifest.breed);
    expect(new Set(breeds).size).toBe(breeds.length);
    // 双向相等：既不允许未登记的品种，也不留一堆没人用的「预留品种」
    expect([...Object.values(BREED_SLUGS)].sort()).toEqual([...breeds].sort());
  });

  it('投递链路同时声明 outbox:read 与 outbox:deliver（pending 查队列需要 read）', async () => {
    const collected = await collectManifests();
    const deliver = collected.actions.find((item) => item.manifest.id === 'deliver-outbox');
    expect(deliver?.manifest.permissions).toEqual(expect.arrayContaining(['outbox:read', 'outbox:deliver']));
    const postcat = collected.agents.find((item) => item.manifest.id === 'postcat');
    expect(postcat?.manifest.permissions).toEqual(
      expect.arrayContaining(['outbox:read', 'outbox:write', 'outbox:deliver']),
    );
  });

  it('插件只依赖 node: 与 @meow-house/sdk，不认识内核', async () => {
    const collected = await collectManifests();
    for (const item of [...collected.actions, ...collected.agents]) {
      const files = (await readdir(item.dir)).filter((name) => /\.(ts|mts|js|mjs)$/.test(name));
      for (const name of files) {
        const text = await readFile(path.join(item.dir, name), 'utf8');
        for (const match of text.matchAll(/from\s+'([^']+)'/g)) {
          const specifier = match[1]!;
          expect(
            ALLOWED_IMPORT.test(specifier),
            `${item.manifest.id}/${name} import 了不该依赖的东西: ${specifier}`,
          ).toBe(true);
        }
      }
    }
  });
});
