import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CapabilitySet } from '../../../packages/core/src/permissions/capabilities.ts';
import { ScriptActionExecutor } from '../../../packages/core/src/agents/executor.ts';
import type { ActionRunHooks } from '../../../packages/core/src/agents/runner.ts';
import type { ResolvedAction } from '../../../packages/core/src/agents/types.ts';

/**
 * 执行器单独验三件容易悄悄坏的事：
 * 1. 打包产物缓存必须跟着源码变——不然改了动作还是跑旧的，比报错更难查；
 * 2. 两次运行并发时各自的 `input` 与 token 不能串（P4 起靠**两个独立子进程**，
 *    进程内那套 ALS 已经不是隔离手段了，但这仍然是最容易退化的一处）；
 * 3. 只声明 prompt 的动作走同一套 ctx，不用另开一条通道。
 *
 * P4 之后这里的「执行器」是 `ScriptActionExecutor`：每一步真的 spawn 一个 `node`，
 * 所以用例本身也顺带证明了「同一份产物可以被两个进程同时加载」。
 */

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'meow-exec-'));
  dirs.push(dir);
  return dir;
}

function actionOf(scriptPath: string | null, promptPath: string | null = null): ResolvedAction {
  return {
    index: 0,
    id: 'demo',
    name: '演示动作',
    room: 'news-house',
    params: { channel: 'news-feed' },
    io: { read: ['news-feed'], write: ['news-raw'] },
    // 执行器本身不判权限（那是 DataService / 内部路由的事），这份夹具给「不受管」即可
    capabilities: CapabilitySet.unrestricted(),
    ai: { provider: 'fake', model: 'fake', temperature: 0 },
    onError: 'stop',
    scriptPath,
    promptPath,
  };
}

function hooksOf(opts: { runId: string; token: string; input: unknown; lines: string[] }): ActionRunHooks {
  const action = actionOf(null);
  return {
    agentId: 'demo-cat',
    runId: opts.runId,
    runToken: opts.token,
    trigger: 'manual',
    chain: [],
    depth: 0,
    parentRunId: null,
    authorizedTargets: [],
    action,
    input: opts.input,
    log: (line: string) => opts.lines.push(line),
    addUsage: () => undefined,
    setState: () => undefined,
  };
}

/** 宿主：只实现这几条内部接口，别的路径直接报错（漏调就是漏测）。 */
function fakeHost() {
  const calls: Array<{ token: string; path: string; body: unknown }> = [];
  return {
    calls,
    host: {
      call: async (token: string, p: string, options?: { method?: string; body?: unknown }) => {
        calls.push({ token, path: p, body: options?.body });
        if (p === '/prompt') return { content: '选出最重要的一条' };
        if (p === '/ai') return { content: '{"ok":true}', usage: { prompt: 3, completion: 2 } };
        if (p === '/log') return { ok: true };
        throw new Error(`未预期的内部接口: ${p}`);
      },
    },
  };
}

describe('ScriptActionExecutor', () => {
  it('脚本改了要跑新的：缓存键跟着源码走', async () => {
    const root = await workspace();
    const dir = path.join(root, 'demo');
    await mkdir(dir, { recursive: true });
    const script = path.join(dir, 'main.ts');
    await writeFile(script, 'export default async () => "v1";\n', 'utf8');

    const executor = new ScriptActionExecutor({ cacheDir: path.join(root, '.cache') });
    const { host } = fakeHost();
    executor.bindHost(host);

    const first = await executor.resolve(actionOf(script))!(
      hooksOf({ runId: 'r1', token: 't1', input: null, lines: [] }),
    );
    expect(first).toBe('v1');

    // 改内容并推进 mtime：真实改文件也会推 mtime，这里显式设一下免得文件系统精度不够
    await writeFile(script, 'export default async () => "v2";\n', 'utf8');
    const later = new Date(Date.now() + 5000);
    await utimes(script, later, later);

    const second = await executor.resolve(actionOf(script))!(
      hooksOf({ runId: 'r2', token: 't2', input: null, lines: [] }),
    );
    expect(second).toBe('v2');
  });

  it('并发两次运行：各自的 input 与 token 不串', async () => {
    const root = await workspace();
    const dir = path.join(root, 'demo');
    await mkdir(dir, { recursive: true });
    const script = path.join(dir, 'main.ts');
    // 两个 await 交叉，正是会暴露「用全局变量存当前运行」的写法
    await writeFile(
      script,
      [
        "import { ctx } from '@meow-house/sdk';",
        'export default async () => {',
        '  const before = ctx.input;',
        '  await new Promise((done) => setTimeout(done, 5));',
        '  await ctx.log(`id=${ctx.runId}`);',
        '  return { before, after: ctx.input, runId: ctx.runId };',
        '};',
        '',
      ].join('\n'),
      'utf8',
    );

    const executor = new ScriptActionExecutor({ cacheDir: path.join(root, '.cache') });
    const { host, calls } = fakeHost();
    executor.bindHost(host);

    const linesA: string[] = [];
    const linesB: string[] = [];
    const [a, b] = await Promise.all([
      executor.resolve(actionOf(script))!(
        hooksOf({ runId: 'run-a', token: 'token-a', input: 'AAA', lines: linesA }),
      ),
      executor.resolve(actionOf(script))!(
        hooksOf({ runId: 'run-b', token: 'token-b', input: 'BBB', lines: linesB }),
      ),
    ]);

    expect(a).toEqual({ before: 'AAA', after: 'AAA', runId: 'run-a' });
    expect(b).toEqual({ before: 'BBB', after: 'BBB', runId: 'run-b' });
    // 每次 ctx.log 都得带着自己那次运行的票，否则内部路由分不清是谁在说话
    const tokens = calls.filter((call) => call.path === '/log').map((call) => call.token).sort();
    expect(tokens).toEqual(['token-a', 'token-b']);
  });

  it('只有 prompt 的动作：走 ctx.prompt + callAI，输出按 JSON 解析', async () => {
    const root = await workspace();
    const dir = path.join(root, 'demo');
    await mkdir(dir, { recursive: true });
    const prompt = path.join(dir, 'prompt.md');
    await writeFile(prompt, '选出最重要的一条', 'utf8');

    const executor = new ScriptActionExecutor({ cacheDir: path.join(root, '.cache') });
    const { host, calls } = fakeHost();
    executor.bindHost(host);

    const output = await executor.resolve(actionOf(null, prompt))!(
      hooksOf({ runId: 'r', token: 't', input: [{ title: 'x' }], lines: [] }),
    );

    expect(output).toEqual({ ok: true });
    // 提示词 + 「只输出 JSON」这句由 SDK 拼，动作文件里不该重复写
    const ai = calls.find((call) => call.path === '/ai');
    const messages = (ai?.body as { messages: Array<{ role: string; content: string }> }).messages;
    expect(messages[0]?.content).toContain('选出最重要的一条');
    expect(messages[0]?.content).toContain('只输出 JSON');
    expect(messages[1]?.content).toBe(JSON.stringify([{ title: 'x' }]));
  });

  it('脚本没有 default 导出：判失败并说清原因', async () => {
    const root = await workspace();
    const dir = path.join(root, 'demo');
    await mkdir(dir, { recursive: true });
    const script = path.join(dir, 'main.ts');
    await writeFile(script, 'export const name = "没有默认导出";\n', 'utf8');

    const executor = new ScriptActionExecutor({ cacheDir: path.join(root, '.cache') });
    const { host } = fakeHost();
    executor.bindHost(host);

    await expect(
      executor.resolve(actionOf(script))!(hooksOf({ runId: 'r', token: 't', input: null, lines: [] })),
    ).rejects.toThrow('没有 default 导出');
  });
});

/**
 * P5 的「按 hash 增量构建」：产物指纹改成了**内容哈希**。
 *
 * 这套用例盯的是挂载卷场景下最容易骗人的两件事：
 * - 容器重建 / rsync 之后**内容没变但 mtime 变了** → 不该重打（旧指纹会白重打一遍）；
 * - 改了一个字符、大小没变、mtime 又恰好落在同一毫秒 → 必须重打（旧指纹会漏）。
 */
describe('产物指纹按内容算', () => {
  async function filesOf(cache: string): Promise<string[]> {
    const dir = path.join(cache, 'demo');
    return (await readdir(dir)).filter((name) => name.endsWith('.mjs')).sort();
  }

  it('内容没变、mtime 变了：产物名不动（不重打）', async () => {
    const root = await workspace();
    const dir = path.join(root, 'demo');
    await mkdir(dir, { recursive: true });
    const script = path.join(dir, 'main.ts');
    await writeFile(script, 'export default async () => "same";\n', 'utf8');

    const cache = path.join(root, '.cache');
    const executor = new ScriptActionExecutor({ cacheDir: cache });
    executor.bindHost(fakeHost().host);

    await executor.resolve(actionOf(script))!(hooksOf({ runId: 'r1', token: 't', input: null, lines: [] }));
    const before = await filesOf(cache);
    expect(before).toHaveLength(1);

    // 只推 mtime（容器重建/resync 的典型效果）
    const later = new Date(Date.now() + 60_000);
    await utimes(script, later, later);

    await executor.resolve(actionOf(script))!(hooksOf({ runId: 'r2', token: 't', input: null, lines: [] }));
    expect(await filesOf(cache)).toEqual(before);
  });

  it('内容改一个字符、大小不变：产物换新，旧产物被清掉（只留当前指纹）', async () => {
    const root = await workspace();
    const dir = path.join(root, 'demo');
    await mkdir(dir, { recursive: true });
    const script = path.join(dir, 'main.ts');
    const v1 = 'export default async () => "aaaa";\n';
    const v2 = 'export default async () => "bbbb";\n';
    expect(v1).toHaveLength(v2.length);
    await writeFile(script, v1, 'utf8');

    const cache = path.join(root, '.cache');
    const executor = new ScriptActionExecutor({ cacheDir: cache });
    executor.bindHost(fakeHost().host);

    const first = await executor.resolve(actionOf(script))!(hooksOf({ runId: 'r1', token: 't', input: null, lines: [] }));
    expect(first).toBe('aaaa');
    const before = await filesOf(cache);

    // 同样长度、不同内容，并且把 mtime **按回原值**：这是「只按大小+mtime 算」的盲区
    const stamp = new Date('2026-01-01T00:00:00Z');
    await utimes(script, stamp, stamp);
    await writeFile(script, v2, 'utf8');
    await utimes(script, stamp, stamp);

    const second = await executor.resolve(actionOf(script))!(hooksOf({ runId: 'r2', token: 't', input: null, lines: [] }));
    expect(second).toBe('bbbb');

    const after = await filesOf(cache);
    expect(after).toHaveLength(1);
    expect(after).not.toEqual(before);
  });
});
