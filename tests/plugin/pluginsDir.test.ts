import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveHousePaths, resolveRoots } from '../../packages/core/src/paths.ts';
import { createHouse, type House } from '../../packages/core/src/house.ts';
import { makeTempRoot, seedFromExamples } from '../core/helpers.ts';

/**
 * 插件扫描根（P5 起「可以挂卷」，P9 起「内置与外挂分开」）。
 *
 * 这一组要证明两件容易出岔子的事：
 * 1. **内核、启动校验、安装器读同一份解析结果**——两边各自拼路径，就会出现
 *    「锁的是镜像里那份、跑的是卷上那份」，被改过的插件顺着这个缝上岗；
 * 2. **两根同名一律拒绝**，不猜。第三方包悄悄顶掉内置猫，首页上还是同名猫、
 *    行为却换了个人写的，这是最难查的一类意外。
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

describe('两个根的解析', () => {
  it('没有环境变量：只有内置根，锁在房根', () => {
    const paths = resolveHousePaths(path.join('tmp', 'house'));
    delete process.env.MEOW_PLUGINS_DIR;
    const roots = resolveRoots(paths);
    expect(roots.external).toBeNull();
    expect(roots.builtin.dir).toBe(path.join(paths.root, 'plugins', 'builtin'));
    expect(roots.builtin.lockFile).toBe(path.join(paths.root, 'plugins.lock.json'));
  });

  it('MEOW_PLUGINS_DIR 成为外挂根；相对路径按房根解析（卷常写成 ./plugins）', () => {
    const paths = resolveHousePaths(path.join('tmp', 'house'));
    process.env.MEOW_PLUGINS_DIR = './vol-plugins';
    expect(resolveRoots(paths).external?.dir).toBe(path.join(paths.root, 'vol-plugins'));
    process.env.MEOW_PLUGINS_DIR = path.resolve('tmp', 'abs-plugins');
    expect(resolveRoots(paths).external?.dir).toBe(path.resolve('tmp', 'abs-plugins'));
  });

  it('外挂指到内置那个目录 = 单根（P5 的「整份挂卷」用法不至于当场炸）', () => {
    const paths = resolveHousePaths(path.join('tmp', 'house'));
    process.env.MEOW_PLUGINS_DIR = './plugins/builtin';
    expect(resolveRoots(paths).external).toBeNull();
  });

  it('外挂的锁跟着卷走：卷根那份优先，其次卷内；MEOW_LOCK_FILE 最高；内置的锁不动', async () => {
    const paths = resolveHousePaths(await workspace());
    const vol = path.join(paths.root, 'vol', 'builtin');
    await mkdir(vol, { recursive: true });
    delete process.env.MEOW_LOCK_FILE;
    process.env.MEOW_PLUGINS_DIR = vol;

    // 卷根还没有 lock：退回**卷内**（不是房根那份——那是内置的锁，混用等于没锁）
    expect(resolveRoots(paths).external?.lockFile).toBe(path.join(vol, 'plugins.lock.json'));

    // 卷根放了一份：就用它——产物与清单必须在一起
    const beside = path.join(paths.root, 'vol', 'plugins.lock.json');
    await writeFile(beside, '{"lockfileVersion":1,"apiVersion":1,"plugins":[]}', 'utf8');
    expect(resolveRoots(paths).external?.lockFile).toBe(beside);

    // 显式指定最高优先
    process.env.MEOW_LOCK_FILE = './custom.lock.json';
    expect(resolveRoots(paths).external?.lockFile).toBe(path.join(paths.root, 'custom.lock.json'));
    // 内置的锁**故意不跟 MEOW_LOCK_FILE 走**：那个变量说的是卷上那份
    expect(resolveRoots(paths).builtin.lockFile).toBe(path.join(paths.root, 'plugins.lock.json'));
  });
});

describe('装配层真的读两个根', () => {
  it('设了 MEOW_PLUGINS_DIR 之后 createHouse 加载到外挂那只猫，且能指出它住在哪个根', async () => {
    const paths = await makeTempRoot('meow-plugins-house-');
    await seedFromExamples(paths);
    const plugins = await workspace();
    await writeAgentPlugin(plugins, 'extern-cat');

    process.env.MEOW_PLUGINS_DIR = plugins;
    const house = await createHouse({ paths, secret: 'test-master', logger: false });
    opened.push(house);

    expect(house.roots.map((root) => root.kind)).toEqual(['builtin', 'external']);
    expect(house.roots[1]?.dir).toBe(plugins);
    // 能写的那一个根是外挂：内置在镜像里通常只读
    expect(house.writableDir).toBe(plugins);
    expect(house.registry.list().map((agent) => agent.id)).toEqual(['extern-cat']);
    expect(house.registry.errorList()).toEqual([]);
    // 每个插件都记得自己来自哪个根（P9 之前这是靠「根 + id」拼出来的）
    expect(house.registry.dirOf('extern-cat')).toBe(path.join(plugins, 'extern-cat'));
    expect(house.library.dirOf('hello')).toBe(path.join(plugins, 'hello'));
  });

  it('两根同 id：拒绝装载，并指出两条路径', async () => {
    const paths = await makeTempRoot('meow-plugins-clash-');
    await seedFromExamples(paths);
    const external = await workspace();
    // 内置根也在临时房里造一份同 id 的猫（真实场景是镜像里的那份）
    await writeAgentPlugin(paths.plugins, 'dup-cat');
    await writeAgentPlugin(external, 'dup-cat');

    process.env.MEOW_PLUGINS_DIR = external;
    await expect(createHouse({ paths, secret: 'test-master', logger: false })).rejects.toThrow(
      /插件 id 在两个扫描根里重复[\s\S]*dup-cat[\s\S]*改 id 或加 @scope/,
    );
    // 报错里两条路径都要在：否则房主分不清「是我整份挂上来了」还是「第三方撞了官方 id」
    await expect(createHouse({ paths, secret: 'test-master', logger: false })).rejects.toThrow(
      new RegExp(`${path.join(paths.plugins, 'dup-cat').replace(/\\/g, '\\\\')}`),
    );
  }, 30_000);
});
