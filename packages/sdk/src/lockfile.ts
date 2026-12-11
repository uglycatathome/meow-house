import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readManifestFile } from './manifestFile.js';

/**
 * `plugins.lock.json`：插件产物的指纹表。**内核与安装器（CLI）共用这一份实现。**
 *
 * 它只解决一件事——**发出去的东西有没有被改过**。所以校验分两类，处置也不同：
 *
 * - **缺插件目录**：用户卸了一个插件，这是合法动作。启动继续，但必须把「谁没了、
 *   谁会因此起不来」写进日志与 `house.pluginIssues`，不能静默降级。
 * - **产物与 lock 不一致 / 冒出未登记的插件**：这不是卸载，是被改过。
 *   启动直接拒绝——带着被改过的内核跑，比不跑更危险。
 *
 * 指纹口径写死在这里，别处不要再算一遍：文件名 + 内容（**CRLF 归一成 LF**）+
 * 跳过运行期目录（`runs/`、`memory/`、`node_modules/`、`dist/`）。Windows 上
 * 工作区是 CRLF、CI 检出是 LF，不归一的话同一份代码两个指纹，lock 永远对不上。
 *
 * 为什么要进 SDK：`meow plugin add` 装完必须能算出与内核**一模一样**的指纹，
 * 否则装好的插件下次启动就被判成「被改动过」。安装器因此直接依赖 SDK，
 * 不必把整个内核（fastify / esbuild）装进 CLI。
 */

export const LOCKFILE_VERSION = 1;

/** 运行期会往插件目录里写的东西，不能进指纹——否则每跑一次班 lock 就过期。 */
const RUNTIME_DIRS = new Set(['node_modules', 'dist', 'runs', 'memory']);

export interface LockedPlugin {
  id: string;
  kind: string;
  version: string;
  entry: string;
  /** `sha256:<hex>` */
  hash: string;
}

export interface PluginLock {
  lockfileVersion: typeof LOCKFILE_VERSION;
  /** 这套产物对应的插件协议版本；内核协议升版时这里要跟着变 */
  apiVersion: number;
  plugins: LockedPlugin[];
}

export interface LockCheck {
  /** 必须拒绝启动的问题：产物被改、出现未登记插件、lock 本身坏了 */
  problems: string[];
  /** 只报错但可继续：lock 里有、目录里没有（被卸载） */
  missing: string[];
}

function normalize(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

/** 单个插件目录的指纹。安装器写 lock 时与内核用同一口径。 */
export async function hashPluginDir(dir: string): Promise<string> {
  const hash = createHash('sha256');
  const walk = async (current: string, prefix: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.startsWith('.') || RUNTIME_DIRS.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full, `${prefix}${entry.name}/`);
        continue;
      }
      if (!entry.isFile()) continue;
      // 路径与内容都进哈希，且用长度分隔：避免「文件名拼起来正好等于另一份内容」这种碰撞
      const body = normalize(await readFile(full, 'utf8'));
      hash.update(`${prefix}${entry.name}\u0000${body.length}\u0000${body}\u0000`);
    }
  };
  await walk(dir, '');
  return `sha256:${hash.digest('hex')}`;
}

/** 扫一遍插件目录，算出「现在磁盘上是什么」。 */
export async function scanPlugins(pluginsDir: string): Promise<{
  plugins: LockedPlugin[];
  problems: string[];
}> {
  const plugins: LockedPlugin[] = [];
  const problems: string[] = [];

  let entries: import('node:fs').Dirent[] = [];
  try {
    entries = await readdir(pluginsDir, { withFileTypes: true });
  } catch {
    return { plugins, problems: [`插件目录不存在: ${pluginsDir}`] };
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = path.join(pluginsDir, entry.name);
    const read = await readManifestFile(dir);
    if (!read.manifest) {
      // 没有清单的目录不参与 lock：它可能是用户自己的临时目录，也可能是仓库没清干净。
      // 真要管它，`problem` 会在下面「未登记插件」里出现（如果 lock 里没有这一项）。
      problems.push(`${entry.name} 缺可读的 plugin.json，无法纳入 lock`);
      continue;
    }
    plugins.push({
      id: read.manifest.id,
      kind: read.manifest.kind,
      version: read.manifest.version,
      entry: read.manifest.entry ?? '',
      hash: await hashPluginDir(dir),
    });
  }

  plugins.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { plugins, problems };
}

export async function buildLock(pluginsDir: string): Promise<PluginLock> {
  const { plugins } = await scanPlugins(pluginsDir);
  return { lockfileVersion: LOCKFILE_VERSION, apiVersion: 1, plugins };
}

export function renderLock(lock: PluginLock): string {
  return `${JSON.stringify(lock, null, 2)}\n`;
}

export async function writeLock(pluginsDir: string, lockPath: string): Promise<PluginLock> {
  const lock = await buildLock(pluginsDir);
  await writeFile(lockPath, renderLock(lock), 'utf8');
  return lock;
}

function parseLock(raw: string): PluginLock | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return `plugins.lock.json 不是合法 JSON: ${String(error)}`;
  }
  const bag = parsed as Partial<PluginLock>;
  if (bag.lockfileVersion !== LOCKFILE_VERSION) {
    return `plugins.lock.json 的 lockfileVersion 必须是 ${LOCKFILE_VERSION}`;
  }
  if (!Array.isArray(bag.plugins)) return 'plugins.lock.json 缺少 plugins 数组';
  for (const item of bag.plugins) {
    if (
      !item ||
      typeof item.id !== 'string' ||
      typeof item.kind !== 'string' ||
      typeof item.version !== 'string' ||
      typeof item.hash !== 'string'
    ) {
      return 'plugins.lock.json 里有条目字段不全（id/kind/version/hash 都要有）';
    }
  }
  return parsed as PluginLock;
}

/**
 * 读 lock 文件。没有文件返回 `null`；文件坏了直接抛——调用方（安装器）宁可停下，
 * 也不要在读不懂的 lock 上做增量修改。
 */
export async function readLock(lockPath: string): Promise<PluginLock | null> {
  let raw: string;
  try {
    raw = await readFile(lockPath, 'utf8');
  } catch {
    return null;
  }
  const parsed = parseLock(raw);
  if (typeof parsed === 'string') throw new Error(parsed);
  return parsed;
}

/**
 * 校验磁盘与 lock。返回 `null` 表示**没有 lock**（开发时可以不生成）。
 *
 * 没 lock 是合法状态：`npm run lock` 之后才有。但仓库里已经提交了一份，
 * 所以正常检出必然有——「没有 lock」只发生在临时根与第一次装。
 */
export async function verifyLock(
  pluginsDir: string,
  lockPath: string,
): Promise<LockCheck | null> {
  let raw: string;
  try {
    raw = await readFile(lockPath, 'utf8');
  } catch {
    return null;
  }

  const parsed = parseLock(raw);
  if (typeof parsed === 'string') return { problems: [parsed], missing: [] };

  const { plugins: onDisk, problems } = await scanPlugins(pluginsDir);
  const missing: string[] = [];
  const byId = new Map(onDisk.map((plugin) => [plugin.id, plugin]));
  const locked = new Map(parsed.plugins.map((plugin) => [plugin.id, plugin]));

  for (const expected of parsed.plugins) {
    const actual = byId.get(expected.id);
    if (!actual) {
      missing.push(`${expected.id}（${expected.kind}）不在 ${pluginsDir} 里`);
      continue;
    }
    byId.delete(expected.id);
    if (actual.version !== expected.version) {
      problems.push(`${expected.id} 版本是 ${actual.version}，lock 里是 ${expected.version}`);
    }
    if (actual.entry !== expected.entry) {
      problems.push(`${expected.id} 入口是 ${actual.entry || '（空）'}，lock 里是 ${expected.entry || '（空）'}`);
    }
    if (actual.hash !== expected.hash) {
      problems.push(`${expected.id} 的产物与 lock 不一致（被改动过，或没重新生成 lock）`);
    }
  }

  // 剩下的就是磁盘上有、lock 里没有的：未登记插件
  for (const extra of byId.values()) {
    problems.push(`${extra.id} 在插件目录里但不在 lock 里`);
  }
  for (const id of locked.keys()) {
    if (!onDisk.some((plugin) => plugin.id === id) && !missing.some((line) => line.startsWith(id))) {
      // 理论上走不到，留着兜住「lock 里重复 id」这类脏数据
      missing.push(`${id} 不在插件目录里`);
    }
  }

  return { problems, missing };
}
