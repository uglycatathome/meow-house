import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  parsePermission,
  pluginRelativePathProblem,
  readLock,
  readManifestFile,
  resolvePluginRoots,
  scanPlugins,
  verifyLock,
  writeLock,
  type PluginManifest,
} from '@meow-house/sdk';
import { CliError } from './errors.js';
import { run, shellCommand } from './exec.js';
import { extractTgz } from './tar.js';

/**
 * `meow plugin add / list / remove`。
 *
 * 三件事必须做对，否则第三方插件就是个「装上就跑飞」的口子：
 *
 * 1. **装之前把权限摊开给人看**：清单里写什么就告诉用户什么，包括「调模型要花钱」。
 * 2. **指纹与内核同一口径**：装完直接刷新 `plugins.lock.json`（用的是 SDK 里那份实现），
 *    否则下次启动会被判成「被改动过」而拒绝启动。
 * 3. **装一半要能回滚**：复制、装依赖、写 lock 任何一步失败，都把目录收掉，
 *    不留一个「目录在、lock 里没有」的残缺状态。
 *
 * 刻意不做的事：**不执行插件自带的安装脚本**（`--ignore-scripts`）。npm 的
 * `postinstall` 是任意代码执行，装插件这件事本身不该顺带跑别人的代码。
 */

export interface PluginTargets {
  root: string;
  /** 装到哪个根：配了外挂根就装外挂（卷上），否则装内置 */
  pluginsDir: string;
  lockFile: string;
  /** 另一个根（有外挂时是内置）：装前查同 id，装完由内核拒绝同名 */
  otherDir: string | null;
  kind: 'builtin' | 'external';
}

export interface TargetOptions {
  root: string;
  pluginsDir?: string;
  lockFile?: string;
}

/**
 * 安装目标 = **外挂根优先**。
 *
 * P9 把内置与外挂分开之后，「往哪装」不再是一个目录，而是一个选择：
 * 配了 `MEOW_PLUGINS_DIR` 就装到卷上（内置在镜像里通常只读，也不该被第三方弄脏）；
 * 没配就还是原来的单根（本机/仓库里跑）。
 */
export function pluginTargets(options: TargetOptions): PluginTargets {
  const roots = resolvePluginRoots({
    root: options.root,
    ...(options.pluginsDir ? { pluginsDir: options.pluginsDir } : {}),
    ...(options.lockFile ? { lockFile: options.lockFile } : {}),
  });
  const target = roots.external ?? roots.builtin;
  return {
    root: options.root,
    pluginsDir: target.dir,
    lockFile: target.lockFile,
    otherDir: roots.external ? roots.builtin.dir : null,
    kind: target.kind,
  };
}

export interface PermissionLine {
  raw: string;
  human: string;
  /** 会花钱 / 会出网 / 能读密钥的，单独标出来 */
  risk: 'write' | 'money' | 'network' | 'secret' | 'none';
}

/**
 * 权限串 → 人话。刻意把「花你的钱」和「会连出去」写成醒目的词：
 * 安装时用户唯一能看的就是这几行，含糊就等于没告知。
 */
export function describePermission(raw: string): PermissionLine {
  const parsed = parsePermission(raw);
  if (!parsed) return { raw, human: `看不懂的权限（协议不匹配）：${raw}`, risk: 'none' };
  switch (parsed.type) {
    case 'data:read':
      return { raw, human: `读数据：${parsed.pattern}`, risk: 'none' };
    case 'data:write':
      return { raw, human: `写数据：${parsed.pattern}`, risk: 'write' };
    case 'ai:call':
      return { raw, human: '调用模型（花你的钱）', risk: 'money' };
    case 'net':
      return { raw, human: `联网：${parsed.url}`, risk: 'network' };
    case 'secret':
      return { raw, human: `读取密钥：${parsed.name}`, risk: 'secret' };
    case 'outbox':
      return {
        raw,
        human:
          parsed.action === 'deliver'
            ? '投递：真的替你发出去'
            : parsed.action === 'write'
              ? '投递：可以往队列里写'
              : '投递：可以查看队列',
        risk: parsed.action === 'read' ? 'none' : 'write',
      };
  }
}

export interface InstallOptions extends TargetOptions {
  yes?: boolean;
  force?: boolean;
  /** 跳过 `npm install --omit=dev`（默认会装，插件带依赖时才有意义） */
  noDeps?: boolean;
  /** 自定义确认回调（测试用；默认读 TTY） */
  confirm?: (info: InstallInfo) => Promise<boolean>;
  /** 过程日志 */
  log?: (line: string) => void;
}

export interface InstallInfo {
  manifest: PluginManifest;
  permissions: PermissionLine[];
  target: string;
}

export interface InstallResult extends InstallInfo {
  lockFile: string;
  depsInstalled: boolean;
}

async function npm(args: string[], cwd: string): Promise<string> {
  const prepared = shellCommand('npm', args);
  try {
    return await run(prepared.command, prepared.args, { cwd, shell: prepared.shell });
  } catch (error) {
    throw new CliError(`${error instanceof Error ? error.message : String(error)}（本机装 Node 了吗）`);
  }
}

/** spec 的三种形态：本地目录、本地 tarball、npm 包名。全部收敛成「一个目录」。 */
async function resolveSource(
  spec: string,
  workDir: string,
  log: (line: string) => void,
): Promise<string> {
  const resolved = path.resolve(spec);
  const local = await stat(resolved).catch(() => null);
  if (local?.isDirectory()) return resolved;
  if (local?.isFile()) {
    const dir = path.join(workDir, 'unpacked');
    log(`解包 ${path.basename(resolved)}`);
    await extractTgz(resolved, dir);
    return dir;
  }
  if (spec.startsWith('.') || spec.startsWith('/') || /^[A-Za-z]:[\\/]/.test(spec)) {
    throw new CliError(`找不到：${spec}`);
  }

  log(`从 npm 取 ${spec}（不会执行它的安装脚本）`);
  const raw = await npm(['pack', spec, '--pack-destination', workDir, '--json'], workDir);
  let parsed: Array<{ filename?: string }> = [];
  try {
    const start = raw.indexOf('[');
    parsed = JSON.parse(raw.slice(start)) as Array<{ filename?: string }>;
  } catch {
    throw new CliError(`npm pack 的输出读不懂：${raw.slice(0, 200)}`);
  }
  const file = parsed[0]?.filename;
  if (!file) throw new CliError(`npm pack 没有产出 tarball：${spec}`);
  const dir = path.join(workDir, 'unpacked');
  await extractTgz(path.join(workDir, file), dir);
  return dir;
}

async function readDeclaredDeps(dir: string): Promise<string[]> {
  try {
    const raw = await readFile(path.join(dir, 'package.json'), 'utf8');
    const bag = JSON.parse(raw) as { dependencies?: Record<string, string> };
    return Object.keys(bag.dependencies ?? {});
  } catch {
    return [];
  }
}

async function defaultConfirm(info: InstallInfo): Promise<boolean> {
  const { createInterface } = await import('node:readline/promises');
  if (!process.stdin.isTTY) {
    throw new CliError('非交互环境：加 --yes 表示「看过权限清单了，装」');
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`装上这些权限，继续？[y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

export async function install(spec: string, options: InstallOptions): Promise<InstallResult> {
  const log = options.log ?? (() => undefined);
  const targets = pluginTargets(options);
  const work = await mkdtemp(path.join(tmpdir(), 'meow-plugin-'));

  try {
    const source = await resolveSource(spec, work, log);
    const read = await readManifestFile(source);
    if (read.error) throw new CliError(`这个包不能装：${read.error}`);
    if (!read.manifest) {
      throw new CliError(
        `缺少 plugin.json：${source}\n第三方插件必须自带清单——内核不猜「它想干什么」。`,
      );
    }
    const manifest = read.manifest;

    // 权限先校验再问人：出现读不懂的能力串，说明它和这份内核不是一个协议，
    // 这时候「装上去再看」只会把问题推到运行时。
    const unknown = manifest.permissions.filter((item) => parsePermission(item) === null);
    if (unknown.length > 0) {
      throw new CliError(`清单里有读不懂的权限：${unknown.join(', ')}（内核 apiVersion 1 不认识）`);
    }

    if (manifest.entry) {
      // 清单里的路径必须落在包内：动作靠它打包，投递器靠它起子进程，
      // `../` 一旦放行就等于让插件读到包外的文件（内核侧也会拒，这里提前说清）。
      const problem = pluginRelativePathProblem(manifest.entry);
      if (problem) throw new CliError(`清单里的 entry 不合法：${problem}`);
      const entry = path.resolve(source, manifest.entry);
      const info = await stat(entry).catch(() => null);
      if (!info?.isFile()) {
        throw new CliError(`清单声明的入口不存在：${manifest.entry}（包没打全？）`);
      }
    }

    // 面板不执行脚本，入口就是那张静态页：装之前确认它在包里，
    // 否则会装出一个「面板列表里有、点开 404」的插件。
    if (manifest.kind === 'panel') {
      if (!manifest.panel) throw new CliError('panel 插件缺少 panel 字段');
      const panelFile = path.resolve(source, manifest.panel);
      const root = path.resolve(source) + path.sep;
      if (!panelFile.startsWith(root)) {
        throw new CliError(`panel 必须是包内相对路径：${manifest.panel}`);
      }
      const info = await stat(panelFile).catch(() => null);
      if (!info?.isFile()) {
        throw new CliError(`清单声明的面板页不存在：${manifest.panel}（包没打全？）`);
      }
    }

    const target = path.join(targets.pluginsDir, manifest.id);
    const existing = await stat(target).catch(() => null);
    if (existing && !options.force) {
      throw new CliError(
        `${manifest.id} 已经装在 ${target}。\n要换版本请先 meow plugin remove ${manifest.id}，或加 --force 覆盖。`,
      );
    }

    // 跨根同名要**当场**挡住：内核启动时会拒绝装载（两条路径），与其让人装完再发现，
    // 不如在这里就说清「内置里已经有一个同名插件」。
    if (targets.otherDir) {
      const clash = await stat(path.join(targets.otherDir, manifest.id)).catch(() => null);
      if (clash) {
        throw new CliError(
          `${manifest.id} 与内置插件同名：${path.join(targets.otherDir, manifest.id)}\n` +
            '内置与外挂不能同 id（内核会拒绝启动）。要让这只插件与内置共存，请改 id 或加 @scope 前缀。',
        );
      }
    }

    const info: InstallInfo = {
      manifest,
      permissions: manifest.permissions.map(describePermission),
      target,
    };

    // 先摊开权限再问人：安装时用户唯一能看的就是这几行，压在确认之后等于没告知。
    log('');
    log(`${manifest.id} ${manifest.version}（${manifest.kind}）`);
    log(
      info.permissions.length === 0
        ? '  不申请任何权限'
        : info.permissions.map((line) => `  · ${line.human}`).join('\n'),
    );
    log(`  装到 ${info.target}`);

    const confirmed = options.confirm
      ? await options.confirm(info)
      : options.yes
        ? true
        : await defaultConfirm(info);
    if (!confirmed) throw new CliError('已取消，什么都没改。', 0);

    if (existing) await rm(target, { recursive: true, force: true });
    await mkdir(targets.pluginsDir, { recursive: true });
    await cp(source, target, {
      recursive: true,
      // 依赖由我们按 package.json 重装（`--ignore-scripts`），别把源目录里那份带进来：
      // 它可能是作者机器上的 node_modules，与本机平台无关不说，还绕过了我们的安装策略。
      filter: (src) => !/[\\/](node_modules|\.git|\.DS_Store)([\\/]|$)/.test(src),
    });

    try {
      const deps = options.noDeps ? [] : await readDeclaredDeps(target);
      if (deps.length > 0) {
        log(`装依赖（${deps.length} 个，不执行安装脚本）`);
        await npm(['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], target);
      }

      // lock 会整体重算：指纹是「整套产物」的性质，只追加一条会让别的插件停在旧指纹上。
      const scan = await scanPlugins(targets.pluginsDir);
      if (scan.problems.length > 0) {
        throw new CliError(
          `插件目录里有无法识别的东西，先处理再装：\n  - ${scan.problems.join('\n  - ')}`,
        );
      }
      await writeLock(targets.pluginsDir, targets.lockFile);
    } catch (error) {
      // 装一半比没装更糟：目录在、lock 里没有，下次启动直接拒绝。
      await rm(target, { recursive: true, force: true });
      throw error;
    }

    return {
      ...info,
      lockFile: targets.lockFile,
      depsInstalled: !options.noDeps && (await readDeclaredDeps(target)).length > 0,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export interface RemoveResult {
  id: string;
  dir: string;
  lockFile: string;
}

export async function remove(id: string, options: TargetOptions): Promise<RemoveResult> {
  const targets = pluginTargets(options);
  const scan = await scanPlugins(targets.pluginsDir);
  const target = scan.plugins.find((plugin) => plugin.id === id);
  if (!target) {
    throw new CliError(`${targets.pluginsDir} 里没有 ${id}（用 meow plugin list 看装了哪些）`);
  }
  // 按 id 找目录而不是拼路径：目录名与清单 id 可以不同，按 id 拼会删错。
  const entries = await readdir(targets.pluginsDir, { withFileTypes: true });
  let dir: string | null = null;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(targets.pluginsDir, entry.name);
    const read = await readManifestFile(candidate);
    if (read.manifest?.id === id) {
      dir = candidate;
      break;
    }
  }
  if (!dir) throw new CliError(`${id} 的目录找不到（清单读不出来）`);

  await rm(dir, { recursive: true, force: true });
  await writeLock(targets.pluginsDir, targets.lockFile);
  return { id, dir, lockFile: targets.lockFile };
}

export interface ListedPlugin {
  id: string;
  kind: string;
  version: string;
  dir: string;
  /** 与 lock 一致 / 不一致 / lock 里没有 */
  locked: 'match' | 'drift' | 'missing';
}

export interface ListResult {
  pluginsDir: string;
  lockFile: string;
  /** lock 整体校验的问题（产物被改、未登记插件…） */
  problems: string[];
  plugins: ListedPlugin[];
}

export async function list(options: TargetOptions): Promise<ListResult> {
  const targets = pluginTargets(options);
  const scan = await scanPlugins(targets.pluginsDir);
  const check = await verifyLock(targets.pluginsDir, targets.lockFile);
  const lock = await readLock(targets.lockFile).catch((error: unknown) => {
    throw new CliError(`${targets.lockFile} 读不懂：${String(error)}`);
  });
  const byId = new Map((lock?.plugins ?? []).map((item) => [item.id, item]));

  return {
    pluginsDir: targets.pluginsDir,
    lockFile: targets.lockFile,
    problems: [...scan.problems, ...(check?.problems ?? [])],
    plugins: scan.plugins.map((plugin) => {
      const locked = byId.get(plugin.id);
      return {
        id: plugin.id,
        kind: plugin.kind,
        version: plugin.version,
        dir: path.join(targets.pluginsDir, plugin.id),
        locked: !locked ? 'missing' : locked.hash === plugin.hash ? 'match' : 'drift',
      };
    }),
  };
}
