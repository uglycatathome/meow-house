import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveHousePaths, resolveLockFile, resolvePluginsDir } from '../../packages/core/src/paths.ts';
import { createHouse, type House } from '../../packages/core/src/house.ts';
import { makeTempRoot, seedFromExamples } from '../core/helpers.ts';

/**
 * 插件外挂（P5）：插件目录与指纹清单位于**同一个可挂载的位置**，
 * 而「本地开发」仍然是仓库里的 `plugins/builtin`。
 *
 * 这一组要证明的只有一件容易出岔子的事：**校验与加载读的是同一个目录**。
 * 两边各自拼路径的写法，会出现「锁的是镜像里那份、跑的是卷上那份」，
 * 被改过的插件就这么顺着缝上岗了。
 */

const tempDirs: string[] = [];
const opened: House[] = [];

async function workspace(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'meow-plugins-dir-'));
  tempDirs.push(dir);
  return dir;
}

/**
 * 一只最小的猫 + 它引用的动作：只为证明「目录解析接上了」，不牵扯调度与执行。
 * `actions` 至少一条（schema 要求），所以顺带写一个只有 prompt 的空动作。
 */
async function writeAgentPlugin(dir: string, id: string): Promise<void> {
  const actionDir = path.join(dir, 'hello');
  await mkdir(actionDir, { recursive: true });
  await writeFile(
    path.join(actionDir, 'action.md'),
    [
      '---',
      'schema: 1',
      'id: hello',
      'name: 问候',
      'room: living-room',
      'params: []',
      'io: { read: [], write: [] }',
      'ai: null',
      'onError: stop',
      'script: main.ts',
      'prompt: null',
      '---',
      '',
    ].join('\n'),
    'utf8',
  );
  await writeFile(path.join(actionDir, 'main.ts'), 'export default async () => null;\n', 'utf8');
  await writeFile(
    path.join(actionDir, 'plugin.json'),
    JSON.stringify({ id: 'hello', kind: 'action', apiVersion: 1, version: '0.1.0', name: 'hello', permissions: [] }, null, 2),
    'utf8',
  );

  const target = path.join(dir, id);
  await mkdir(target, { recursive: true });
  await writeFile(
    path.join(target, 'agent.md'),
    [
      '---',
      'schema: 3',
      `id: ${id}`,
      `cat: { name: ${id}, role: 测试, breed: 短毛, palette: { coat: "#000", accent: "#fff" } }`,
      'triggers:',
      '  - manual: true',
      'limits: { timeoutSec: 30, retries: 0, maxConcurrent: 1, misfire: skip }',
      'ai: { provider: example-openai-compatible, model: example-model, temperature: 0 }',
      'io: { read: [], write: [] }',
      'actions:', '  - { id: hello, mode: reference, params: {} }',
      '---',
      '',
    ].join('\n'),
    'utf8',
  );
  await writeFile(
    path.join(target, 'plugin.json'),
    JSON.stringify({ id, kind: 'agent', apiVersion: 1, version: '0.1.0', name: id, breed: id, permissions: [] }, null, 2),
    'utf8',
  );
}

afterEach(async () => {
  for (const house of opened.splice(0)) await house.app.close();
  delete process.env.MEOW_PLUGINS_DIR;
  delete process.env.MEOW_LOCK_FILE;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('插件目录解析', () => {
  it('没有环境变量：落到房根下的默认位置', () => {
    const paths = resolveHousePaths(path.join('tmp', 'house'));
    delete process.env.MEOW_PLUGINS_DIR;
    expect(resolvePluginsDir(paths)).toBe(path.join(paths.root, 'plugins', 'builtin'));
    // 显式参数优先于一切
    expect(resolvePluginsDir(paths, path.join('tmp', 'vol', 'plugins'))).toBe(path.join(paths.root, 'tmp', 'vol', 'plugins'));
  });

  it('MEOW_PLUGINS_DIR 生效；相对路径按房根解析（卷常写成 ./plugins）', () => {
    const paths = resolveHousePaths(path.join('tmp', 'house'));
    process.env.MEOW_PLUGINS_DIR = './vol-plugins';
    expect(resolvePluginsDir(paths)).toBe(path.join(paths.root, 'vol-plugins'));
    process.env.MEOW_PLUGINS_DIR = path.resolve('tmp', 'abs-plugins');
    expect(resolvePluginsDir(paths)).toBe(path.resolve('tmp', 'abs-plugins'));
  });

  it('lock 跟着插件走：目录旁边那份优先，MEOW_LOCK_FILE 最高优先级', async () => {
    const paths = resolveHousePaths(await workspace());
    const vol = path.join(paths.root, 'vol', 'builtin');
    await mkdir(vol, { recursive: true });
    delete process.env.MEOW_LOCK_FILE;

    // 卷上还没有 lock：退回房根默认那份
    expect(resolveLockFile(paths, vol)).toBe(path.join(paths.root, 'plugins.lock.json'));

    // 卷根放了一份 lock：就用它——产物与清单必须在一起
    const beside = path.join(paths.root, 'vol', 'plugins.lock.json');
    await writeFile(beside, '{"lockfileVersion":1,"apiVersion":1,"plugins":[]}', 'utf8');
    expect(resolveLockFile(paths, vol)).toBe(beside);

    // 显式指定最高优先
    process.env.MEOW_LOCK_FILE = './custom.lock.json';
    expect(resolveLockFile(paths, vol)).toBe(path.join(paths.root, 'custom.lock.json'));
  });
});

describe('装配层真的读外挂目录', () => {
  it('设了 MEOW_PLUGINS_DIR 之后 createHouse 不传 pluginsDir 也能加载到那只猫', async () => {
    const paths = await makeTempRoot('meow-plugins-house-');
    await seedFromExamples(paths);
    const plugins = await workspace();
    await writeAgentPlugin(plugins, 'extern-cat');

    process.env.MEOW_PLUGINS_DIR = plugins;
    const house = await createHouse({ paths, secret: 'test-master', logger: false });
    opened.push(house);

    expect(house.pluginsDir).toBe(plugins);
    expect(house.registry.list().map((agent) => agent.id)).toEqual(['extern-cat']);
    expect(house.registry.errorList()).toEqual([]);
  });
});
