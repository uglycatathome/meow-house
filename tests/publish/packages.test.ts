import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { scaffold } from '../../packages/cli/src/scaffold.ts';
import { validateManifest } from '../../packages/sdk/src/index.ts';
import { checkContract } from '../../packages/testkit/src/contract.ts';
import { cleanupTempDirs, makeTempDir } from '../core/helpers.ts';

/**
 * 发布形态的门禁。
 *
 * 这一组用例存在的理由很具体（P6 前 HANDOFF 里写的那条）：
 * 各包的 `exports` 曾经指向 **TS 源码**，那只在本仓里能跑；
 * 一旦 `npm publish`，用户 `npm i @meow-house/sdk` 装下去拿到的是 `.ts`，
 * Node 直接报无法加载——而所有测试都是绿的。
 *
 * 所以这里不测行为，只测**「发出去的东西是不是自洽的」**。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PACKAGES = ['sdk', 'testkit', 'core', 'cli'] as const;

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, 'utf8')) as T;
}

interface Packing {
  name: string;
  version: string;
  license?: string;
  main?: string;
  types?: string;
  exports?: Record<string, { types?: string; import?: string; default?: string }>;
  files?: string[];
  scripts?: Record<string, string>;
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
}

describe('每个包都按「发布产物」组织', () => {
  it('版本、许可与根一致（首发 0.1.0，四个包同步）', async () => {
    const root = await readJson<{ version: string; license?: string }>(path.join(repoRoot, 'package.json'));
    for (const pkg of PACKAGES) {
      const manifest = await readJson<Packing>(path.join(repoRoot, 'packages', pkg, 'package.json'));
      expect(manifest.version, pkg).toBe(root.version);
      expect(manifest.license, pkg).toBe('Apache-2.0');
    }
  });

  it('exports 指向 dist 产物，绝不指回 TS 源码', async () => {
    for (const pkg of PACKAGES) {
      const manifest = await readJson<Packing>(path.join(repoRoot, 'packages', pkg, 'package.json'));
      const entry = manifest.exports?.['.'];
      expect(entry, pkg).toBeTruthy();
      expect(entry?.import, pkg).toBe('./dist/index.js');
      expect(entry?.types, pkg).toBe('./dist/index.d.ts');
      // 这两行是真正的回归点：源码路径一出现，装下去就跑不起来
      expect(entry?.import?.endsWith('.ts'), pkg).toBe(false);
      expect(manifest.main, pkg).toBe('./dist/index.js');
      expect(manifest.types, pkg).toBe('./dist/index.d.ts');
    }
  });

  it('files 里必须有 dist；发布前必须构建（prepublishOnly）', async () => {
    for (const pkg of PACKAGES) {
      const manifest = await readJson<Packing>(path.join(repoRoot, 'packages', pkg, 'package.json'));
      expect(manifest.files, pkg).toContain('dist');
      expect(manifest.scripts?.prepublishOnly, pkg).toBe('npm run build');
      expect(manifest.scripts?.build, pkg).toBe('tsc -p tsconfig.build.json');
    }
  });

  it('CLI 的 bin 指向构建产物，并且模板随包发', async () => {
    const manifest = await readJson<Packing>(path.join(repoRoot, 'packages', 'cli', 'package.json'));
    expect(manifest.bin?.meow).toBe('./dist/main.js');
    expect(manifest.files).toContain('templates');
  });

  it('内核跨包只用包名（相对路径在发布后的布局里会指错地方）', async () => {
    for (const pkg of PACKAGES) {
      const dir = path.join(repoRoot, 'packages', pkg, 'src');
      const files = await listTs(dir);
      for (const file of files) {
        const text = await readFile(file, 'utf8');
        expect(text, `${pkg}/${path.relative(dir, file)}`).not.toMatch(/from '[^']*\/sdk\/src\//);
      }
    }
  });
});

async function listTs(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listTs(full)));
    else if (entry.name.endsWith('.ts')) files.push(full);
  }
  return files;
}

describe('模板 hello-cat 是一个能过契约检查的插件', () => {
  const templateDir = path.join(repoRoot, 'packages', 'cli', 'templates', 'hello-cat');

  it('生成出来的插件清单合规，且 contract 检查（fixtures 成对、entry 存在）通过', async () => {
    // 模板本身带 {{id}} 占位符（不是合法 id），所以校验必须针对「生成之后」的东西——
    // 这也正是用户拿到的那个形态。
    const root = await makeTempDir('meow-template-');
    const made = await scaffold({ name: 'hello-cat', dir: path.join(root, 'hello-cat'), cwd: root });
    const manifest = JSON.parse(await readFile(path.join(made.dir, 'plugin.json'), 'utf8')) as unknown;
    const checked = validateManifest(manifest);
    expect(checked.ok).toBe(true);

    const files = await flat(made.dir);
    expect(files).toContain('action.md');
    expect(files).toContain('main.ts');
    const report = checkContract(manifest, files);
    expect(report.issues).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it('模板自身不残留未替换之外的占位符写法（{{id}} / {{title}} 是唯一两种）', async () => {
    const files = await flat(templateDir);
    for (const rel of files) {
      if (!/\.(md|json|ts|mjs)$/.test(rel)) continue;
      const text = await readFile(path.join(templateDir, rel), 'utf8');
      for (const match of text.matchAll(/\{\{([^}]*)\}\}/g)) {
        expect(['id', 'title'], `${rel} 里的 ${match[0]}`).toContain(match[1]);
      }
    }
  });
});

async function flat(dir: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await flat(path.join(dir, entry.name), rel)));
    else files.push(rel);
  }
  return files;
}

// 用例建的临时目录统一在文件收尾清掉（8GB 的机器，几轮不清理就积起来了）
import { afterAll } from 'vitest';
afterAll(cleanupTempDirs);
