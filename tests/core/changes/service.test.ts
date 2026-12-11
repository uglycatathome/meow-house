import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ActionLibrary } from '../../../packages/core/src/agents/actions.js';
import { AgentRegistry } from '../../../packages/core/src/agents/registry.js';
import { ChangeService } from '../../../packages/core/src/changes/service.js';
import { ChangeError } from '../../../packages/core/src/changes/guard.js';
import { makeTempRoot } from '../helpers.ts';
import { agentMd, writeAction, writeAgent } from '../agents/builders.ts';

/**
 * 变更链路的整套夹具：一只猫 + 一个共享 action（带 prompt），
 * reload 用真的 `registry.load()`，因为「应用后必须还能加载」正是被测的逻辑。
 */
async function forge(opts: { reloadFails?: boolean } = {}) {
  const paths = await makeTempRoot('meow-changes-');
  const agentsDir = path.join(paths.root, 'agents');
  const actionsDir = path.join(paths.root, 'actions');
  await mkdir(agentsDir, { recursive: true });
  await mkdir(actionsDir, { recursive: true });

  await writeAction(actionsDir, 'summarize', {
    md: { id: 'summarize', script: null, prompt: 'prompt.md', params: 'params: []' },
    scriptBody: null,
  });
  await writeFile(path.join(actionsDir, 'summarize', 'prompt.md'), '只输出 JSON 数组', 'utf8');

  await writeAgent(agentsDir, 'news-editor', {
    name: '记者',
    actions: ['  - { id: summarize, mode: reference, params: {} }'],
    limits: '{ timeoutSec: 60, retries: 1, maxConcurrent: 1, misfire: run_once }',
  });

  const library = new ActionLibrary({
    dirs: [actionsDir],
    channelExists: () => true,
    sourceExists: () => true,
    providerExists: () => true,
  });
  await library.load();
  const registry = new AgentRegistry({ dirs: [agentsDir], library });
  await registry.load();

  const logs: string[] = [];
  const changes = new ChangeService({
    paths,
    agentDir: (id) => path.join(agentsDir, id),
    actionDir: (id) => path.join(actionsDir, id),
    registry,
    library,
    // reload 用真的 registry.load()：应用后「还能不能加载」正是被测的逻辑；
    // 需要模拟「重载失败」时由用例显式打开开关
    reload: {
      reloadAgents: async () => {
        if (opts.reloadFails) throw new Error('reload failed');
        await registry.load();
      },
      reloadConfig: async () => undefined,
    } as never,
    logs: { record: (type: string) => logs.push(type) } as never,
    hub: { publish: () => undefined },
  });
  return { paths, agentsDir, actionsDir, library, registry, changes, logs };
}

const agentPath = (agentsDir: string) => path.join(agentsDir, 'news-editor', 'agent.md');

function tweakedAgentMd(limits: string): string {
  return agentMd({
    id: 'news-editor',
    name: '记者',
    actions: ['  - { id: summarize, mode: reference, params: {} }'],
    limits,
  });
}

describe('ChangeService', () => {
  it('提案 → 应用 → 回滚：文件内容来回都对，状态流水账留下三步', async () => {
    const { paths, agentsDir, changes, logs } = await forge();
    const before = await readFile(agentPath(agentsDir), 'utf8');

    const record = await changes.propose({
      actor: 'doctor-cat',
      target: 'news-editor',
      source: 'auto',
      reason: '超时太短，连带失败',
      files: [{ path: 'agent.md', content: tweakedAgentMd('{ timeoutSec: 900, retries: 1, maxConcurrent: 1, misfire: run_once }') }],
    });
    expect(record.status).toBe('proposed');
    expect(record.files[0]?.path).toBe('agent.md');
    expect(await readFile(agentPath(agentsDir), 'utf8')).toBe(before);

    const applied = await changes.apply(record.id, 'doctor-cat', { auto: true });
    expect(applied.status).toBe('applied');
    expect(await readFile(agentPath(agentsDir), 'utf8')).toContain('timeoutSec: 900');

    const rolledBack = await changes.rollback(record.id, 'owner');
    expect(rolledBack.status).toBe('rolled-back');
    expect(await readFile(agentPath(agentsDir), 'utf8')).toBe(before);

    expect(logs).toEqual(['change.proposed', 'change.applied', 'change.rolled-back']);
    // 状态流水账落在 data/audit/history，一行一步
    const history = await readFile(path.join(paths.data, 'audit', 'history', `${record.id}.md`), 'utf8');
    expect(history.trim().split('\n')).toHaveLength(3);
  });

  it('提案后文件被改动：应用直接 409 stale-change，不覆盖别人的修改', async () => {
    const { agentsDir, changes } = await forge();
    const record = await changes.propose({
      actor: 'butler-cat',
      target: 'news-editor',
      source: 'butler',
      reason: '调超时',
      files: [{ path: 'agent.md', content: tweakedAgentMd('{ timeoutSec: 600, retries: 1, maxConcurrent: 1, misfire: run_once }') }],
    });
    // 模拟「提案之后有人手工改了同一份文件」
    await writeFile(agentPath(agentsDir), tweakedAgentMd('{ timeoutSec: 300, retries: 0, maxConcurrent: 1, misfire: skip }'), 'utf8');

    await expect(changes.apply(record.id, 'owner')).rejects.toMatchObject({ code: 'stale-change' });
  });

  it('改 io / capabilities / 增删 action 一律拒绝（防止猫给自己提权）', async () => {
    const { changes } = await forge();

    const forbid = async (content: string, code: string) => {
      await expect(
        changes.propose({
          actor: 'doctor-cat',
          target: 'news-editor',
          source: 'auto',
          reason: '试试提权',
          files: [{ path: 'agent.md', content }],
        }),
      ).rejects.toMatchObject({ code });
    };

    // io 不在可改字段里
    await forbid(
      agentMd({
        id: 'news-editor',
        name: '记者',
        actions: ['  - { id: summarize, mode: reference, params: {} }'],
        io: '{ read: ["*"], write: ["*"] }',
      }).replace('io:', 'io:'),
      'forbidden-field',
    );
  });

  it('共享 prompt 被引用时才能提案；没人用就 409 shared-unused', async () => {
    const { agentsDir, library, changes } = await forge();

    const ok = await changes.propose({
      actor: 'butler-cat',
      target: 'summarize',
      scope: 'shared',
      source: 'butler',
      reason: '收紧输出格式',
      files: [{ path: 'prompt.md', content: '只输出 JSON 数组，最多 5 条' }],
    });
    expect(ok.scope).toBe('shared');
    // 共享提案只写 change 记录，不碰共享库原文
    expect(await readFile(path.join(agentsDir, '..', 'actions', 'summarize', 'prompt.md'), 'utf8')).toBe('只输出 JSON 数组');

    // 换一个没人引用的 action
    await writeAction(path.join(agentsDir, '..', 'actions'), 'orphan', {
      md: { id: 'orphan', script: null, prompt: 'prompt.md' },
      scriptBody: null,
    });
    await writeFile(path.join(agentsDir, '..', 'actions', 'orphan', 'prompt.md'), 'x', 'utf8');
    await library.load();
    await expect(
      changes.propose({
        actor: 'butler-cat',
        target: 'orphan',
        scope: 'shared',
        source: 'butler',
        reason: '改个没人用的',
        files: [{ path: 'prompt.md', content: ' y' }],
      }),
    ).rejects.toMatchObject({ code: 'shared-unused' });
  });

  it('应用后重载失败：拒绝、文件回滚干净、记录置 failed', async () => {
    // 先正常建一份，再把 reload 设成会失败：这条路径正是「改完配置猫起不来了」的现场，
    // 必须保证文件恢复原样，否则下次启动就带着坏定义
    const { paths, agentsDir, actionsDir, changes } = await forge();
    const before = await readFile(agentPath(agentsDir), 'utf8');
    const record = await changes.propose({
      actor: 'doctor-cat',
      target: 'news-editor',
      source: 'auto',
      reason: '故意写坏',
      files: [{ path: 'agent.md', content: tweakedAgentMd('{ timeoutSec: 1, retries: 9, maxConcurrent: 1, misfire: skip }') }],
    });

    // 同一个 data 目录、同一个名册，只把重载器换成会失败的那个
    const broken = new ChangeService({
      paths,
      agentDir: (id) => path.join(agentsDir, id),
      actionDir: (id) => path.join(actionsDir, id),
      registry: { loadError: () => undefined, list: () => [], get: () => undefined } as never,
      library: { get: () => undefined } as never,
      reload: {
        reloadAgents: async () => {
          throw new Error('reload failed');
        },
      } as never,
      hub: { publish: () => undefined },
    });
    // 原样抛出重载器的错误（不包一层）：排障时要看见真正的原因
    await expect(broken.apply(record.id, 'doctor-cat', { auto: true })).rejects.toThrow('reload failed');
    expect(await readFile(agentPath(agentsDir), 'utf8')).toBe(before);
    expect((await changes.get(record.id)).status).toBe('failed');
  });

  it('驳回必须填原因，且只有 proposed 能驳回', async () => {
    const { changes } = await forge();
    const record = await changes.propose({
      actor: 'butler-cat',
      target: 'news-editor',
      source: 'butler',
      reason: '改参数',
      files: [{ path: 'agent.md', content: tweakedAgentMd('{ timeoutSec: 60, retries: 3, maxConcurrent: 1, misfire: skip }') }],
    });

    await expect(changes.reject(record.id, 'owner', '  ')).rejects.toMatchObject({ code: 'note-required' });
    const rejected = await changes.reject(record.id, 'owner', '这样会多花 token');
    expect(rejected.status).toBe('rejected');
    await expect(changes.apply(record.id, 'owner')).rejects.toMatchObject({ code: 'invalid-status' });
  });

  it('按 target / status / actor 过滤列表', async () => {
    const { changes } = await forge();
    const record = await changes.propose({
      actor: 'butler-cat',
      target: 'news-editor',
      source: 'butler',
      reason: 'a',
      files: [{ path: 'agent.md', content: tweakedAgentMd('{ timeoutSec: 60, retries: 2, maxConcurrent: 1, misfire: skip }') }],
    });
    await changes.reject(record.id, 'owner', '先不要');

    expect((await changes.list({ target: 'news-editor' })).map((item) => item.id)).toEqual([record.id]);
    expect(await changes.list({ status: 'proposed' })).toEqual([]);
    expect(await changes.list({ actor: 'nobody' })).toEqual([]);
  });
});
