import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ActionLibrary } from '../../packages/core/src/agents/actions.ts';
import { AgentRegistry } from '../../packages/core/src/agents/registry.ts';
import { makeTempRoot } from '../core/helpers.ts';
import { agentMd, actionMd } from '../core/agents/builders.ts';

/**
 * 「一个品种 = 一只猫」的落地测试。
 *
 * 这条规则只对**声明了 `breed` 的插件**生效：slug 是协议层的身份键，中文品种只是
 * 展示名。没有清单的老目录如果也按标识名判重，会把「两只猫都写着短毛」
 * 当成重复品种 —— 那不是冲突，只是没填品种。
 */

async function forge(breeds: Array<string | null>) {
  const paths = await makeTempRoot('meow-breed-');
  const agentsDir = path.join(paths.root, 'plugins', 'builtin');
  const actionsDir = agentsDir;
  await mkdir(path.join(actionsDir, 'noop'), { recursive: true });
  await writeFile(
    path.join(actionsDir, 'noop', 'action.md'),
    actionMd({ id: 'noop', io: 'io: { read: [], write: [] }' }),
    'utf8',
  );
  await writeFile(path.join(actionsDir, 'noop', 'main.ts'), 'export default async () => undefined;\n', 'utf8');

  for (const [index, breed] of breeds.entries()) {
    const id = `cat-${index + 1}`;
    const dir = path.join(agentsDir, id);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'agent.md'),
      agentMd({ id, name: id, actions: ['  - { id: noop, mode: reference, params: {} }'] }),
      'utf8',
    );
    if (breed) {
      await writeFile(
        path.join(dir, 'plugin.json'),
        JSON.stringify({
          id,
          kind: 'agent',
          apiVersion: 1,
          version: '0.1.0',
          name: id,
          breed,
          permissions: [],
          entry: 'agent.md',
        }),
        'utf8',
      );
    }
  }

  const library = new ActionLibrary({
    dirs: [actionsDir],
    channelExists: () => true,
    sourceExists: () => true,
    providerExists: () => true,
    requireManifest: false,
  });
  await library.load();
  const registry = new AgentRegistry({ dirs: [agentsDir], library, requireManifest: false });
  await registry.load();
  return registry;
}

describe('品种唯一性', () => {
  it('同一 slug 装第二只：后来者被拒，先来的照常上岗', async () => {
    const registry = await forge(['tabby', 'tabby']);
    expect(registry.list().map((agent) => agent.id)).toEqual(['cat-1']);
    const errors = registry.errorList();
    expect(errors).toHaveLength(1);
    expect(errors[0]!.id).toBe('cat-2');
    expect(errors[0]!.error).toContain('tabby');
    expect(errors[0]!.error).toContain('cat-1');
  });

  it('不同 slug 互不影响；没声明 breed 的老目录不参与判重', async () => {
    const registry = await forge(['tabby', 'siamese', null, null]);
    expect(registry.list().map((agent) => agent.id).sort()).toEqual([
      'cat-1',
      'cat-2',
      'cat-3',
      'cat-4',
    ]);
    expect(registry.errorList()).toEqual([]);
  });
});
