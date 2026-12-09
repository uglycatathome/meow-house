import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveHousePaths, type HousePaths } from '../../packages/core/src/paths.ts';

/**
 * 临时目录登记表。每个用例可以随便建，`afterAll` 统一删 —— 这台机器只有 8GB，
 * 跑几轮测试留下上百个目录不只是脏，还会让下次 `meow-*` 前缀的排障分不清谁是谁。
 */
const tempDirs: string[] = [];

export async function makeTempDir(prefix = 'meow-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * 每个用例一个独立根目录。前缀统一 `meow-test-`，方便失败后一眼看出归属。
 * 不写仓库里的 config/ data/ —— 那两个目录永不进仓，测试也不该往里写。
 */
export async function makeTempRoot(prefix = 'meow-test-'): Promise<HousePaths> {
  return resolveHousePaths(await makeTempDir(prefix));
}

export async function cleanupTempDirs(): Promise<void> {
  const dirs = tempDirs.splice(0, tempDirs.length);
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
}

let cachedExamples: { config: string; data: string } | null = null;

/** 仓库里的示例目录绝对路径（只读用）。 */
export function exampleSources(): { config: string; data: string } {
  if (!cachedExamples) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    // tests/core/helpers.ts → 仓库根
    const repoRoot = path.resolve(here, '../..');
    cachedExamples = {
      config: path.join(repoRoot, 'config-example'),
      data: path.join(repoRoot, 'data-example'),
    };
  }
  return cachedExamples;
}

/** 把 config-example / data-example 复制成临时根下的 config/ 与 data/。 */
export async function seedFromExamples(paths: HousePaths): Promise<void> {
  const src = exampleSources();
  await cp(src.config, paths.config, { recursive: true });
  await cp(src.data, paths.data, { recursive: true });
}
