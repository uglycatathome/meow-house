import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createHouse, type House } from '../../packages/core/src/house.ts';
import { verifyLock, writeLock } from '../../packages/core/src/plugins/lock.ts';
import type { HousePaths } from '../../packages/core/src/paths.ts';
import { makeTempDir, makeTempRoot } from '../core/helpers.ts';

/**
 * `plugins.lock.json` 的四条边界，以及 P2 的存活验收。
 *
 * 这里刻意用**仓库里真的 plugins/builtin 副本**，不造假插件：lock 的哈希口径
 * （跳过 runs/memory、CRLF 归一）只有在真目录上才有意义。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const REAL_PLUGINS = path.join(repoRoot, 'plugins', 'builtin');

const houses: House[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const house of houses.splice(0)) {
    await house.scheduler.stop();
    await house.reload.close();
    await house.app.close();
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** 拷一份真插件目录 + 生成对应 lock，返回可随意改动的现场。 */
async function sandbox(): Promise<{ dir: string; plugins: string; lock: string }> {
  const dir = await makeTempDir('meow-lock-');
  dirs.push(dir);
  const plugins = path.join(dir, 'plugins', 'builtin');
  await mkdir(path.dirname(plugins), { recursive: true });
  await cp(REAL_PLUGINS, plugins, { recursive: true });
  const lock = path.join(dir, 'plugins.lock.json');
  await writeLock(plugins, lock);
  return { dir, plugins, lock };
}

const CHANNELS = [
  ['news-feed', 'inbox'],
  ['news-raw', 'inbox'],
  ['news-invest', 'channels'],
  ['news-startup', 'channels'],
  ['news-side', 'channels'],
  ['news-career', 'channels'],
  ['news-topic', 'channels'],
  ['news-life', 'channels'],
  ['invest-weekly', 'channels'],
  ['invest-position', 'channels'],
] as const;

/**
 * 一份能让「真 6 只猫 + 18 个动作」全部解析通过的配置。
 * 只写名册校验会读到的三样：频道、源、provider。
 */
async function seedConfig(paths: HousePaths): Promise<void> {
  await cp(path.join(repoRoot, 'config-example'), paths.config, { recursive: true });
  await mkdir(paths.data, { recursive: true });

  await writeFile(
    path.join(paths.config, 'channels.md'),
    [
      '---',
      'schema: 1',
      'kind: channels',
      'channels:',
      ...CHANNELS.flatMap(([id, zone]) => [
        `  - id: ${id}`,
        `    title: ${id}`,
        `    zone: ${zone}`,
        `    retention: normal`,
      ]),
      '---',
      '',
    ].join('\n'),
    'utf8',
  );

  await writeFile(
    path.join(paths.config, 'providers.md'),
    [
      '---',
      'schema: 1',
      'kind: providers',
      'providers:',
      '  - id: deepseek',
      '    base_url: https://api.example.com/v1',
      '    api_key_enc: REPLACE_WITH_ENCRYPTED_KEY',
      '    default_model: example-model',
      '---',
      '',
    ].join('\n'),
    'utf8',
  );
}

describe('plugins.lock.json', () => {
  it('仓库里的 lock 与 plugins/builtin 一致', async () => {
    const result = await verifyLock(REAL_PLUGINS, path.join(repoRoot, 'plugins.lock.json'));
    expect(result).not.toBeNull();
    expect(result!.problems).toEqual([]);
    expect(result!.missing).toEqual([]);
  });

  it('没有 lock 是合法状态：返回 null，不拦人', async () => {
    const { plugins, dir } = await sandbox();
    expect(await verifyLock(plugins, path.join(dir, 'nope.lock.json'))).toBeNull();
  });

  it('插件目录被删：算 missing，不算被改', async () => {
    const { plugins, lock } = await sandbox();
    await rm(path.join(plugins, 'archive'), { recursive: true, force: true });

    const result = await verifyLock(plugins, lock);
    expect(result!.problems).toEqual([]);
    expect(result!.missing.join()).toContain('archive');
  });

  it('产物被改：算 problems（启动要拒绝）', async () => {
    const { plugins, lock } = await sandbox();
    const file = path.join(plugins, 'triage', 'main.ts');
    await writeFile(file, `${await readFile(file, 'utf8')}\n// 偷偷改一行\n`, 'utf8');

    const result = await verifyLock(plugins, lock);
    expect(result!.problems.join()).toContain('triage');
  });

  it('冒出未登记的插件：算 problems', async () => {
    const { plugins, lock } = await sandbox();
    const extra = path.join(plugins, 'sneaky');
    await mkdir(extra, { recursive: true });
    await writeFile(path.join(extra, 'action.md'), '---\nschema: 1\nid: sneaky\n---\n', 'utf8');
    await writeFile(
      path.join(extra, 'plugin.json'),
      JSON.stringify({
        id: 'sneaky',
        kind: 'action',
        apiVersion: 1,
        version: '0.1.0',
        name: '没登记的一步',
        permissions: [],
      }),
      'utf8',
    );

    const result = await verifyLock(plugins, lock);
    expect(result!.problems.join()).toContain('sneaky');
  });

  it('坏掉的 lock（不是 JSON）也要被当成问题，而不是静默放过', async () => {
    const { plugins, lock } = await sandbox();
    await writeFile(lock, '{ this is not json', 'utf8');
    const result = await verifyLock(plugins, lock);
    expect(result!.problems.join()).toContain('不是合法 JSON');
  });
});

describe('删掉一个内置插件后内核仍能启动', () => {
  it('启动成功，并在名册里点名「哪只猫缺哪个动作」', async () => {
    const { plugins } = await sandbox();
    await rm(path.join(plugins, 'archive'), { recursive: true, force: true });

    const paths = await makeTempRoot('meow-lockboot-');
    await seedConfig(paths);

    // 不抛错就是「仍能启动」；缺的插件由名册在加载期点出来
    const house = await createHouse({
      paths,
      secret: 'test-master',
      pluginsDir: plugins,
      logger: false,
    });
    houses.push(house);

    const errors = house.registry.errorList();
    const newsEditor = errors.find((item) => item.id === 'news-editor');
    expect(newsEditor, `期望 news-editor 报错，实际只有 ${JSON.stringify(errors)}`).toBeTruthy();
    expect(newsEditor!.error).toContain('archive');

    // 其余的猫照常上岗：少一个动作不该让整屋停摆
    expect(house.registry.list().map((agent) => agent.id)).toContain('digest-editor');
    expect(house.registry.list()).toHaveLength(5);
  }, 60_000);
});
