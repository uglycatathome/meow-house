import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { main } from '../../packages/cli/src/main.ts';
import { verifyLock } from '../../packages/core/src/plugins/lock.ts';
import { actionSchema } from '../../packages/core/src/agents/schema.ts';
import { readMd } from '../../packages/core/src/lib/mdFile.ts';
import { validateManifest } from '../../packages/sdk/src/index.ts';
import { resolveHousePaths, resolveRoots } from '../../packages/core/src/paths.ts';
import { cleanupTempDirs, makeTempDir, makeTempRoot, seedFromExamples } from '../core/helpers.ts';

afterAll(cleanupTempDirs);

interface Outcome {
  code: number;
  out: string;
  err: string;
}

async function run(argv: string[], cwd: string): Promise<Outcome> {
  let out = '';
  let err = '';
  const code = await main(argv, {
    cwd,
    stdout: (text) => (out += text),
    stderr: (text) => (err += text),
  });
  return { code, out, err };
}

const ACTION_MD = (id: string): string =>
  [
    '---',
    'schema: 1',
    `id: ${id}`,
    `name: ${id}`,
    'room: living-room',
    'params: []',
    'io: { read: [], write: [] }',
    'ai: null',
    'onError: stop',
    'script: main.ts',
    'prompt: null',
    '---',
    '',
  ].join('\n');

async function writePlugin(
  dir: string,
  options: { id?: string; permissions?: string[]; version?: string; script?: string; manifest?: boolean } = {},
): Promise<string> {
  const id = options.id ?? 'hello';
  await mkdir(dir, { recursive: true });
  if (options.manifest !== false) {
    await writeFile(
      path.join(dir, 'plugin.json'),
      `${JSON.stringify(
        {
          id,
          kind: 'action',
          apiVersion: 1,
          version: options.version ?? '0.1.0',
          name: id,
          entry: 'main.ts',
          permissions: options.permissions ?? [],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
  }
  await writeFile(path.join(dir, 'action.md'), ACTION_MD(id), 'utf8');
  await writeFile(path.join(dir, 'main.ts'), options.script ?? 'export default async () => null;\n', 'utf8');
  return dir;
}

describe('meow new：模板生成', () => {
  it('生成的插件清单、定义与入口都能被内核读进去', async () => {
    const root = await makeTempDir('meow-cli-new-');
    const result = await run(['new', 'hello-cat', '--title', '问候猫'], root);

    expect(result.code).toBe(0);
    const dir = path.join(root, 'hello-cat');
    expect(result.out).toContain(dir);

    const manifest = JSON.parse(await readFile(path.join(dir, 'plugin.json'), 'utf8')) as unknown;
    const checked = validateManifest(manifest);
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect(checked.manifest.id).toBe('hello-cat');
      expect(checked.manifest.name).toBe('问候猫');
      expect(checked.manifest.kind).toBe('action');
    }

    // action.md 是内核真正吃的那个文件：占位符没换干净，这里就会整条解析失败
    const action = actionSchema.parse((await readMd(path.join(dir, 'action.md'))).data);
    expect(action.id).toBe('hello-cat');
    expect(action.script).toBe('main.ts');

    const files = await readdir(dir);
    expect(files).toContain('fixtures');
    expect(files).toContain('README.md');
    // 包名与显示名都替换了，不是留一堆 {{id}}
    const pkg = await readFile(path.join(dir, 'package.json'), 'utf8');
    expect(pkg).toContain('"name": "meow-plugin-hello-cat"');
    expect(pkg).not.toContain('{{');
  });

  it('目标目录非空时拒绝，且不覆盖已有文件', async () => {
    const root = await makeTempDir('meow-cli-new-busy-');
    const dir = path.join(root, 'busy');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'keep.txt'), '别动我', 'utf8');

    await expect(run(['new', 'busy'], root)).rejects.toThrow('目录非空');
    expect(await readFile(path.join(dir, 'keep.txt'), 'utf8')).toBe('别动我');
  });

  it('空目录可以直接用', async () => {
    const root = await makeTempDir('meow-cli-new-empty-');
    await mkdir(path.join(root, 'empty'), { recursive: true });
    const result = await run(['new', 'empty'], root);
    expect(result.code).toBe(0);
  });

  it('非法 id 直接拒绝（它是 lock 的键）', async () => {
    const root = await makeTempDir('meow-cli-new-bad-');
    await expect(run(['new', 'Hello Cat'], root)).rejects.toThrow('连字符');
  });
});

describe('meow plugin add / list / remove', () => {
  it('装上本地目录：目录就位、权限摊开、lock 与内核口径一致', async () => {
    const root = await makeTempDir('meow-cli-add-');
    const src = await writePlugin(path.join(root, 'src', 'hello'), {
      permissions: ['data:write:digest', 'ai:call'],
    });

    const result = await run(['plugin', 'add', src, '--root', root, '--yes'], root);
    expect(result.code).toBe(0);
    // 权限清单必须出现在**确认之前**，否则等于没告知
    expect(result.out).toContain('写数据：digest');
    expect(result.out).toContain('调用模型（花你的钱）');

    const target = path.join(root, 'plugins', 'builtin', 'hello');
    expect(await readdir(target)).toContain('main.ts');

    // 这里用内核自己的校验函数：装完之后启动不该被拦
    const check = await verifyLock(path.join(root, 'plugins', 'builtin'), path.join(root, 'plugins.lock.json'));
    expect(check?.problems).toEqual([]);
    expect(check?.missing).toEqual([]);
  });

  it('非交互环境不加 --yes 就拒绝（不能默认替用户点同意）', async () => {
    const root = await makeTempDir('meow-cli-add-tty-');
    const src = await writePlugin(path.join(root, 'src', 'hello'));
    await expect(run(['plugin', 'add', src, '--root', root], root)).rejects.toThrow('--yes');
  });

  it('读不懂的权限串拒绝安装（协议不匹配就别装上去再看）', async () => {
    const root = await makeTempDir('meow-cli-add-perm-');
    const src = await writePlugin(path.join(root, 'src', 'weird'), { permissions: ['weird:thing'] });
    await expect(run(['plugin', 'add', src, '--root', root, '--yes'], root)).rejects.toThrow('读不懂的权限');
    expect(await readdir(path.join(root, 'plugins', 'builtin')).catch(() => [])).toEqual([]);
  });

  it('没有 plugin.json 一律不装（内核不猜它想干什么）', async () => {
    const root = await makeTempDir('meow-cli-add-nomanifest-');
    const src = await writePlugin(path.join(root, 'src', 'bare'), { manifest: false });
    await expect(run(['plugin', 'add', src, '--root', root, '--yes'], root)).rejects.toThrow('缺少 plugin.json');
  });

  it('装了没登记会拖垮整座屋：目录里冒出不认识的东西就中止且不留残骸', async () => {
    const root = await makeTempDir('meow-cli-add-junk-');
    const src = await writePlugin(path.join(root, 'src', 'hello'));
    const junk = path.join(root, 'plugins', 'builtin', 'junk');
    await mkdir(junk, { recursive: true });
    await writeFile(path.join(junk, 'readme.txt'), '没有 plugin.json 的目录', 'utf8');

    await expect(run(['plugin', 'add', src, '--root', root, '--yes'], root)).rejects.toThrow('无法识别');
    // 回滚要干净：目录不该留，否则下次启动被判「未登记插件」
    expect(await readdir(path.join(root, 'plugins', 'builtin')).catch(() => [])).toEqual(['junk']);
  });

  it('装 v1 的猫：提示台词要房主自己写（不拦安装，但别让人猜）', async () => {
    const root = await makeTempDir('meow-cli-v1cat-');
    const src = path.join(root, 'src', 'old-cat');
    await mkdir(src, { recursive: true });
    await writeFile(
      path.join(src, 'agent.md'),
      [
        '---',
        'schema: 3',
        'id: old-cat',
        'cat: { name: 老猫, role: 测试, breed: 三花, palette: { coat: "#c9a227", accent: "#8b5e34" } }',
        'triggers: [{ manual: true }]',
        'limits: { timeoutSec: 60, retries: 0, maxConcurrent: 1, misfire: skip }',
        'ai: { provider: p, model: m, temperature: 0 }',
        'io: { read: [], write: [] }',
        'actions: [{ id: old-cat, mode: reference, params: {} }]',
        '---',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      path.join(src, 'plugin.json'),
      JSON.stringify({ id: 'old-cat', kind: 'agent', apiVersion: 1, version: '0.1.0', name: '老猫', breed: 'calico', entry: 'agent.md', permissions: [] }, null, 2),
      'utf8',
    );

    const result = await run(['plugin', 'add', src, '--root', root, '--yes'], root);
    expect(result.code).toBe(0);
    expect(result.out).toContain('协议 v1');
    expect(result.out).toContain('apiVersion 2');
  });

  it('重复安装要人明确说覆盖，--force 之后版本跟着走', async () => {
    const root = await makeTempDir('meow-cli-add-again-');
    const src = await writePlugin(path.join(root, 'src', 'hello'));
    await run(['plugin', 'add', src, '--root', root, '--yes'], root);

    await expect(run(['plugin', 'add', src, '--root', root, '--yes'], root)).rejects.toThrow('已经装');
    await writePlugin(src, { version: '0.2.0' });
    const forced = await run(['plugin', 'add', src, '--root', root, '--yes', '--force'], root);
    expect(forced.code).toBe(0);

    const listed = await run(['plugin', 'list', '--root', root, '--json'], root);
    const parsed = JSON.parse(listed.out) as { plugins: Array<{ version: string; locked: string }> };
    expect(parsed.plugins[0]).toMatchObject({ version: '0.2.0', locked: 'match' });
  });

  it('改动已装插件后 list 报不一致并给出非零退出码', async () => {
    const root = await makeTempDir('meow-cli-drift-');
    const src = await writePlugin(path.join(root, 'src', 'hello'));
    await run(['plugin', 'add', src, '--root', root, '--yes'], root);

    await writeFile(path.join(root, 'plugins', 'builtin', 'hello', 'main.ts'), 'export default async () => ({ hacked: true });\n', 'utf8');
    const listed = await run(['plugin', 'list', '--root', root], root);
    expect(listed.code).toBe(1);
    expect(listed.err).toContain('产物与 lock 不一致');
  });

  it('remove 删目录并重算 lock', async () => {
    const root = await makeTempDir('meow-cli-remove-');
    const src = await writePlugin(path.join(root, 'src', 'hello'));
    await run(['plugin', 'add', src, '--root', root, '--yes'], root);

    const removed = await run(['plugin', 'remove', 'hello', '--root', root], root);
    expect(removed.code).toBe(0);

    const lock = JSON.parse(await readFile(path.join(root, 'plugins.lock.json'), 'utf8')) as { plugins: unknown[] };
    expect(lock.plugins).toEqual([]);
    await expect(run(['plugin', 'remove', 'hello', '--root', root], root)).rejects.toThrow('没有 hello');
  });

  it('外挂根启用时，与内置同 id 的包当场拒绝（不等启动才炸）', async () => {
    const root = await makeTempDir('meow-cli-clash-');
    const volume = path.join(root, 'vol', 'plugins');
    const src = await writePlugin(path.join(root, 'src', 'hello'));
    // 内置根里已有一个同名插件（真实场景是镜像里那份官方插件）
    const builtin = path.join(root, 'plugins', 'builtin');
    await mkdir(builtin, { recursive: true });
    await writePlugin(path.join(builtin, 'hello'));

    const previous = process.env.MEOW_PLUGINS_DIR;
    process.env.MEOW_PLUGINS_DIR = volume;
    try {
      await expect(run(['plugin', 'add', src, '--root', root, '--yes'], root)).rejects.toThrow(
        /与内置插件同名[\s\S]*改 id 或加 @scope/,
      );
      // 拒绝之后不能留下半份目录：那会让下次启动报「内外两根重复」
      await expect(readdir(path.join(volume, 'hello'))).rejects.toThrow();
    } finally {
      if (previous === undefined) delete process.env.MEOW_PLUGINS_DIR;
      else process.env.MEOW_PLUGINS_DIR = previous;
    }
  });

  it('MEOW_PLUGINS_DIR 指到卷上时，安装与内核解析到同一个 lock 路径', async () => {
    const root = await makeTempDir('meow-cli-volume-');
    const volume = path.join(root, 'vol', 'plugins');
    const src = await writePlugin(path.join(root, 'src', 'hello'));

    const previous = process.env.MEOW_PLUGINS_DIR;
    process.env.MEOW_PLUGINS_DIR = volume;
    try {
      const result = await run(['plugin', 'add', src, '--root', root, '--yes'], root);
      expect(result.code).toBe(0);
      expect(result.out).toContain(volume);
      expect(await readdir(path.join(volume, 'hello'))).toContain('plugin.json');

      // P9：卷上的 lock **不再**回落到房根那份——那是内置的锁，混用等于没锁。
      // 安装器写在卷里（卷根没有 lock 时的默认位置），内核按同一份解析去读。
      const expected = resolveRoots(resolveHousePaths(root), { pluginsDir: volume }).external!.lockFile;
      expect(result.out).toContain(expected);
      expect(await readFile(expected, 'utf8')).toContain('"hello"');
    } finally {
      if (previous === undefined) delete process.env.MEOW_PLUGINS_DIR;
      else process.env.MEOW_PLUGINS_DIR = previous;
    }
  });
});

describe('meow doctor', () => {
  it('空房根：点名缺配置，退出码非零', async () => {
    const root = await makeTempDir('meow-cli-doctor-empty-');
    const result = await run(['doctor', '--root', root], root);
    expect(result.code).toBe(1);
    expect(result.out).toContain('✗ 配置目录');
  });

  it('配置齐、插件与 lock 一致：通过，并给出数据盘点', async () => {
    const paths = await makeTempRoot('meow-cli-doctor-ok-');
    await seedFromExamples(paths);
    const src = await writePlugin(path.join(paths.root, 'src', 'hello'));
    await run(['plugin', 'add', src, '--root', paths.root, '--yes'], paths.root);

    const result = await run(['doctor', '--root', paths.root, '--data'], paths.root);
    expect(result.out).toContain('✓ 配置七件套');
    expect(result.out).toContain('✓ 数据目录');
    expect(result.out).toContain('✓ 指纹清单');
    expect(result.code).toBe(0);
  });

  it('--json 输出可被脚本读', async () => {
    const root = await makeTempDir('meow-cli-doctor-json-');
    const result = await run(['doctor', '--root', root, '--json'], root);
    const parsed = JSON.parse(result.out) as { ok: boolean; checks: Array<{ id: string; status: string }> };
    expect(parsed.ok).toBe(false);
    expect(parsed.checks.find((item) => item.id === 'config.dir')?.status).toBe('fail');
  });

  it('清单写坏：点名到插件目录，退出码非零', async () => {
    const paths = await makeTempRoot('meow-cli-doctor-bad-manifest-');
    await seedFromExamples(paths);
    const dir = path.join(paths.plugins, 'broken');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'plugin.json'), '{ 这不是 JSON', 'utf8');

    const result = await run(['doctor', '--root', paths.root], paths.root);
    expect(result.out).toContain('✗ 内置插件清单');
    expect(result.out).toContain('broken');
    expect(result.code).toBe(1);
  });
});

describe('参数解析', () => {
  it('--flag=value / --flag value / 布尔 flag 都能认', async () => {
    const { parseArgs } = await import('../../packages/cli/src/main.ts');
    const parsed = parseArgs(['plugin', 'add', './x', '--root=/tmp/a', '--yes', '--dir', '/tmp/b']);
    expect(parsed.positionals).toEqual(['plugin', 'add', './x']);
    expect(parsed.flags.get('root')).toBe('/tmp/a');
    expect(parsed.flags.get('yes')).toBe(true);
    expect(parsed.flags.get('dir')).toBe('/tmp/b');
  });
});
