import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ActionLibrary } from '../../../packages/core/src/agents/actions.ts';
import { AgentRegistry } from '../../../packages/core/src/agents/registry.ts';
import { makeTempRoot } from '../helpers.ts';
import { agentMd, writeAction, writeAgent } from './builders.ts';

async function forge() {
  const paths = await makeTempRoot('meow-registry-');
  const actionsDir = path.join(paths.root, 'actions');
  const agentsDir = path.join(paths.root, 'agents');
  await mkdir(actionsDir, { recursive: true });
  await mkdir(agentsDir, { recursive: true });
  await writeAction(actionsDir, 'fetch');
  await writeAction(actionsDir, 'summarize', { md: { id: 'summarize', script: null, prompt: 'prompt.md' } });
  await writeFile(path.join(actionsDir, 'summarize', 'prompt.md'), '只输出 JSON 数组', 'utf8');
  const library = new ActionLibrary({
    dirs: [actionsDir],
    channelExists: () => true,
    sourceExists: () => true,
    providerExists: () => true,
  });
  const registry = new AgentRegistry({ dirs: [agentsDir], library });
  await library.load();
  return { paths, actionsDir, agentsDir, library, registry };
}

const twoActions = [
  '  - { id: fetch, mode: reference, params: {} }',
  '  - { id: summarize, mode: reference, params: {} }',
];

describe('AgentRegistry', () => {
  it('读定义并按顺序解析 action（脚本与只带 prompt 的都收）', async () => {
    const { registry, agentsDir } = await forge();
    await writeAgent(agentsDir, 'cat', { actions: twoActions });

    await registry.load();

    expect(registry.get('cat')?.actions).toHaveLength(2);
    expect(registry.list().map((agent) => agent.id)).toEqual(['cat']);
    expect(registry.resolved('cat').map((action) => action.id)).toEqual(['fetch', 'summarize']);
    expect(registry.resolved('cat')[1]?.promptPath).toMatch(/prompt\.md$/);
  });

  it('id 与目录名不一致：这只猫不进名册，错误按目录记住', async () => {
    const { registry, agentsDir } = await forge();
    // 目录叫 typo-dir，里面的 id 却是 cat
    await mkdir(path.join(agentsDir, 'typo-dir'), { recursive: true });
    await writeFile(
      path.join(agentsDir, 'typo-dir', 'agent.md'),
      agentMd({ id: 'cat', actions: ['  - { id: fetch, mode: reference, params: {} }'] }),
      'utf8',
    );

    await registry.load();

    expect(registry.get('cat')).toBeUndefined();
    expect(registry.loadError('typo-dir')).toBe('agent id 与目录名不一致');
  });

  it('action 重复、引用了不存在的 action：整只猫加载失败', async () => {
    const { registry, agentsDir } = await forge();
    await writeAgent(agentsDir, 'dup', {
      actions: ['  - { id: fetch, mode: reference, params: {} }', '  - { id: fetch, mode: reference, params: {} }'],
    });
    await writeAgent(agentsDir, 'ghost', { actions: ['  - { id: nope, mode: reference, params: {} }'] });

    await registry.load();

    expect(registry.get('dup')).toBeUndefined();
    expect(registry.loadError('dup')).toBe('action 不能重复');
    expect(registry.loadError('ghost')).toMatch(/未找到 action: nope/);
    expect(registry.errorList().map((item) => item.id).sort()).toEqual(['dup', 'ghost']);
  });

  it('改坏了定义：沿用上一版，不把这只猫从名册里抹掉', async () => {
    const { registry, agentsDir } = await forge();
    await writeAgent(agentsDir, 'cat', { actions: ['  - { id: fetch, mode: reference, params: {} }'] });
    await registry.load();

    await writeFile(path.join(agentsDir, 'cat', 'agent.md'), '---\nschema: 3\nid: cat\n---\n', 'utf8');
    await registry.load();

    expect(registry.get('cat')).toBeTruthy();
    expect(registry.loadError('cat')).toMatch(/triggers|cat|actions/i);
  });

  it('并发 reload 不会看到半张名册', async () => {
    const { registry, agentsDir } = await forge();
    await writeAgent(agentsDir, 'cat', { actions: ['  - { id: fetch, mode: reference, params: {} }'] });

    await Promise.all([registry.load(), registry.load(), registry.load()]);

    expect(registry.get('cat')).toBeTruthy();
  });

  it('没有 agents 目录是合法状态：空名册、不抛错', async () => {
    const { registry, agentsDir } = await forge();
    await rm(agentsDir, { recursive: true, force: true });

    await expect(registry.load()).resolves.toBeUndefined();
    expect(registry.list()).toEqual([]);
  });
});
