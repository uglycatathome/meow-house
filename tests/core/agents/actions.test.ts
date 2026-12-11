import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ActionLibrary } from '../../../packages/core/src/agents/actions.ts';
import { CopyService } from '../../../packages/core/src/agents/copy.ts';
import type { AgentMetaV3 } from '../../../packages/core/src/agents/types.ts';
import { makeTempRoot } from '../helpers.ts';
import { writeAction } from './builders.ts';

/** 一台最小的机器：临时根 + 共享 action 库目录 + 猫目录。 */
async function forge() {
  const paths = await makeTempRoot('meow-agents-');
  const actionsDir = path.join(paths.root, 'actions');
  const agentsDir = path.join(paths.root, 'agents');
  await mkdir(actionsDir, { recursive: true });
  await mkdir(agentsDir, { recursive: true });
  const library = new ActionLibrary({
    dirs: [actionsDir, agentsDir],
    channelExists: (id) => id === 'news',
    sourceExists: (id) => id === 'hn',
    providerExists: (id) => id === 'fake',
  });
  /** 测试里的猫都住在 <root>/agents/<id>：目录由 id 定，别在库那边猜 */
  const resolveAgent = (meta: AgentMetaV3) => library.resolveAgent(meta, path.join(agentsDir, meta.id));
  return { paths, actionsDir, agentsDir, library, resolveAgent };
}

function cat(actions: AgentMetaV3['actions'] = [{ id: 'fetch', mode: 'reference', params: {} }]): AgentMetaV3 {
  return {
    schema: 3,
    id: 'cat',
    cat: { name: '咪', role: '测试', breed: '短毛', palette: { coat: '#000', accent: '#fff' } },
    triggers: [{ manual: true }],
    limits: { timeoutSec: 30, retries: 0, maxConcurrent: 1, misfire: 'skip' },
    ai: { provider: 'fake', model: 'fake-model', temperature: 0.3 },
    io: { read: [], write: [] },
    actions,
  };
}

describe('ActionLibrary', () => {
  it('加载目录里的 action；id 与目录名不一致只记错误，不抛', async () => {
    const { actionsDir,  library, resolveAgent } = await forge();
    await writeAction(actionsDir, 'fetch'); // action.md 里的 id 就是 fetch
    await writeAction(actionsDir, 'wrong-dir', { md: { id: 'other' } });

    await library.load();

    expect(library.get('fetch')?.room).toBe('news-house');
    expect(library.errorsList()).toEqual([
      { id: 'wrong-dir', error: 'action id 与目录名不一致: other' },
    ]);
  });

  it('声明了 script 却没有文件：加载期就记错误', async () => {
    const { actionsDir,  library, resolveAgent } = await forge();
    await mkdir(path.join(actionsDir, 'ghost'), { recursive: true });
    await writeFile(
      path.join(actionsDir, 'ghost', 'action.md'),
      ['---', 'schema: 1', 'id: ghost', 'name: ghost', 'room: news-house', 'script: missing.ts', '---', ''].join('\n'),
      'utf8',
    );

    await library.load();

    expect(library.get('ghost')).toBeUndefined();
    expect(library.errorsList()[0]?.id).toBe('ghost');
  });

  it('resolveAgent 填默认参数、替换 io 里的频道占位符', async () => {
    const { actionsDir,  library, resolveAgent } = await forge();
    await writeAction(actionsDir, 'fetch', {
      md: {
        id: 'fetch',
        params: ['params:', '  - { key: channel, label: 频道, type: channel, required: true }'].join('\n'),
        io: 'io: { read: ["{{channel}}"], write: [] }',
      },
    });
    await library.load();

    const resolved = resolveAgent(cat([{ id: 'fetch', mode: 'reference', params: { channel: 'news' } }]));

    expect(resolved[0]?.io.read).toEqual(['news']);
    expect(resolved[0]?.ai).toEqual({ provider: 'fake', model: 'fake-model', temperature: 0.3 });
  });

  it('参数默认值来自 action.md，猫可以覆盖', async () => {
    const { actionsDir,  library, resolveAgent } = await forge();
    await writeAction(actionsDir, 'fetch', {
      md: {
        id: 'fetch',
        params: ['params:', '  - { key: max, label: 上限, type: number, default: 10 }'].join('\n'),
      },
    });
    await library.load();

    expect(resolveAgent(cat([{ id: 'fetch', mode: 'reference', params: {} }]))[0]?.params).toEqual({ max: 10 });
    expect(
      resolveAgent(cat([{ id: 'fetch', mode: 'reference', params: { max: 3 } }]))[0]?.params,
    ).toEqual({ max: 3 });
  });

  it('缺必填参数、类型不符、引用不存在的频道/源/provider 都抛错', async () => {
    const { actionsDir,  library, resolveAgent } = await forge();
    await writeAction(actionsDir, 'fetch', {
      md: {
        id: 'fetch',
        params: ['params:', '  - { key: channel, label: 频道, type: channel, required: true }'].join('\n'),
      },
    });
    await writeAction(actionsDir, 'bad-io', { md: { id: 'bad-io', io: 'io: { read: [ghost-channel], write: [] }' } });
    await writeAction(actionsDir, 'bad-provider', { md: { id: 'bad-provider' } });
    await library.load();

    // 缺参数
    expect(() => resolveAgent(cat([{ id: 'fetch', mode: 'reference', params: {} }]))).toThrow(
      /缺少参数 channel/,
    );
    // 频道不存在（频道参数类型当场校验）
    expect(() =>
      resolveAgent(cat([{ id: 'fetch', mode: 'reference', params: { channel: 'nope' } }])),
    ).toThrow(/需要 存在的频道/);
    // 数字参数收了字符串
    await writeAction(actionsDir, 'num', {
      md: { id: 'num', params: ['params:', '  - { key: max, label: 上限, type: number }'].join('\n') },
    });
    await library.load();
    expect(() => resolveAgent(cat([{ id: 'num', mode: 'reference', params: { max: 'ten' } }]))).toThrow(
      /需要 数字/,
    );
    // io 引用了不存在的频道
    expect(() => resolveAgent(cat([{ id: 'bad-io', mode: 'reference', params: {} }]))).toThrow(
      /不存在的频道: ghost-channel/,
    );
    // action 覆盖 provider 的情况单独造一只猫
    const other = { ...cat([{ id: 'bad-provider', mode: 'reference', params: {} }]), ai: { provider: 'ghost', model: 'm', temperature: 0 } };
    expect(() => resolveAgent(other as AgentMetaV3)).toThrow(/provider 不存在: ghost/);
  });

  it('copy 模式的脚本落在猫目录，缺副本文件当场报错', async () => {
    const { actionsDir, agentsDir,  library, resolveAgent } = await forge();
    await writeAction(actionsDir, 'fetch');
    await library.load();

    expect(() =>
      resolveAgent(cat([{ id: 'fetch', mode: 'copy', params: {} }])),
    ).toThrow(/私有副本缺少文件/);

    await mkdir(path.join(agentsDir, 'cat', 'actions', 'fetch'), { recursive: true });
    await writeFile(path.join(agentsDir, 'cat', 'actions', 'fetch', 'main.ts'), 'export default async () => [];\n');
    const resolved = resolveAgent(cat([{ id: 'fetch', mode: 'copy', params: {} }]));
    expect(resolved[0]?.scriptPath).toBe(path.join(agentsDir, 'cat', 'actions', 'fetch', 'main.ts'));
  });
});

describe('CopyService', () => {
  it('拷一份到猫目录并记源哈希；源库改了才提示有更新', async () => {
    const { actionsDir, agentsDir } = await forge();
    await writeAction(actionsDir, 'fetch');
    const copy = new CopyService({
      actionDir: (id) => path.join(actionsDir, id),
      agentDir: (id) => path.join(agentsDir, id),
    });

    const meta = await copy.createCopy('cat', 'fetch');
    expect(meta.sourceId).toBe('fetch');
    expect(await copy.hasUpdate('cat', 'fetch')).toBe(false);

    // 改源库内容 → 有更新
    await writeFile(path.join(actionsDir, 'fetch', 'main.ts'), 'export default async () => [1];\n');
    expect(await copy.hasUpdate('cat', 'fetch')).toBe(true);

    // 同步后哈希对上，副本内容也换新
    await copy.syncFromLibrary('cat', 'fetch');
    expect(await copy.hasUpdate('cat', 'fetch')).toBe(false);
    expect(await copy.readCopyMeta('cat', 'fetch')).toMatchObject({ sourceId: 'fetch' });

    await copy.removeCopy('cat', 'fetch');
    expect(await copy.readCopyMeta('cat', 'fetch')).toBeNull();
  });

  it('没有元数据的副本不算「有更新」（还没建过）', async () => {
    const { actionsDir, agentsDir } = await forge();
    await writeAction(actionsDir, 'fetch');
    const copy = new CopyService({
      actionDir: (id) => path.join(actionsDir, id),
      agentDir: (id) => path.join(agentsDir, id),
    });
    expect(await copy.hasUpdate('cat', 'fetch')).toBe(false);
  });
});
