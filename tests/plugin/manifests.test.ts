import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PLUGIN_API_VERSION, parsePermission, validateManifest } from '../../packages/sdk/src/index.ts';
import { collectManifests, renderManifest } from '../../scripts/plugin-manifests.ts';

/**
 * 18 个动作清单的守门测试。验四件事：
 *
 * 1. **清单与 `action.md` 一致**：磁盘上的 `plugin.json` 必须逐字等于从 `action.md`
 *    派生出来的结果。改动作忘了跑生成器，这里就红——这是清单唯一会悄悄说谎的方式。
 * 2. **清单本身合法**：走 SDK 的 `validateManifest`（内核侧用的是同一个函数）。
 * 3. **权限字符串能被解析**：`data:write:{{channelPrefix}}-invest` 这类带模板的，
 *    也要过 `parsePermission`，否则 P3 做闸门时会静默丢权限。
 * 4. **不越界**：动作只能 import `node:`、`@meow-house/sdk` 与自己的相对文件。
 *    这条是 P2 验收里「plugins/builtin 中不存在 import '@meow-house/core'」的前置版本。
 */

const ALLOWED_IMPORT = /^(node:|@meow-house\/sdk$|\.\.?\/)/;

describe('内置动作的 plugin.json', () => {
  it('每一份都与 action.md 派生结果一致（改动作要跑生成器）', async () => {
    const collected = await collectManifests();
    expect(collected).toHaveLength(18);

    for (const item of collected) {
      const file = path.join(item.dir, 'plugin.json');
      const onDisk = await readFile(file, 'utf8');
      expect(onDisk, `${item.manifest.id} 的清单已过期，跑 npm run manifests`).toBe(
        renderManifest(item.manifest),
      );
    }
  });

  it('清单合法、id 唯一、kind 与协议版本正确', async () => {
    const collected = await collectManifests();
    const ids = new Set<string>();
    for (const { manifest } of collected) {
      const checked = validateManifest(manifest);
      expect(checked.ok, `${manifest.id}: ${JSON.stringify(checked)}`).toBe(true);
      expect(manifest.kind).toBe('action');
      expect(manifest.apiVersion).toBe(PLUGIN_API_VERSION);
      expect(ids.has(manifest.id)).toBe(false);
      ids.add(manifest.id);
    }
  });

  it('每一项权限都能被解析（含 {{参数}} 模板）', async () => {
    const collected = await collectManifests();
    for (const { manifest } of collected) {
      for (const raw of manifest.permissions) {
        expect(parsePermission(raw), `${manifest.id} 的权限无法解析: ${raw}`).not.toBeNull();
      }
    }
  });

  it('动作只依赖 node: 与 @meow-house/sdk，不认识内核', async () => {
    const collected = await collectManifests();
    for (const { dir, manifest } of collected) {
      const files = (await readdir(dir)).filter((name) => /\.(ts|mts|js|mjs)$/.test(name));
      for (const name of files) {
        const text = await readFile(path.join(dir, name), 'utf8');
        for (const match of text.matchAll(/from\s+'([^']+)'/g)) {
          const specifier = match[1]!;
          expect(
            ALLOWED_IMPORT.test(specifier),
            `${manifest.id}/${name} import 了不该依赖的东西: ${specifier}`,
          ).toBe(true);
        }
      }
    }
  });
});
