#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { apiDeprecation, PLUGIN_API_VERSION } from '@meow-house/sdk';
import { doctor, formatDoctor } from './doctor.js';
import { CliError } from './errors.js';
import { install, list, remove } from './install.js';
import { scaffold } from './scaffold.js';
import { readVersion } from './version.js';

/**
 * `meow` 命令行。两类命令，别混：
 *
 * - **房运维**（`new` / `plugin` / `doctor`）：任何装了 CLI 的机器都能用，不需要仓库。
 *   第三方作者接触到的就是这几条。
 * - **仓库维护**（`dev` / `boundary` / `typecheck`）：只在检出本仓时可用，
 *   它们是给内核开发者用的，装了个 CLI 就想跑 `meow boundary` 会得到一句明确的拒绝。
 */

export interface CliIo {
  cwd?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

const HELP = `meow — meow-house 命令行（v{{version}}）

房运维（任何机器可用）：
  meow new <id> [--dir <目录>] [--title <显示名>] [--force]
                                从 hello-cat 模板生成一个插件
  meow plugin add <spec> [--root <房根>] [--yes] [--force] [--no-deps]
                                spec 可以是目录、.tgz 或 npm 包名（可带 @version）
                                装前打印权限清单并要求确认；装完自动刷新 plugins.lock.json
  meow plugin list [--root <房根>] [--json]
                                列出已装插件，并标出与 lock 不一致的那些
  meow plugin remove <id> [--root <房根>]
  meow doctor [--root <房根>] [--data] [--json]
                                体检：配置七件套 / 数据目录 / 插件指纹 / 首页名册

仓库维护（只在检出本仓时可用）：
  meow dev                      启动内核（优先 tsx watch，退化为 node dist）
  meow boundary                 边界门禁
  meow typecheck                类型检查

通用：
  meow help / --version

房根优先级：--root > MEOW_ROOT > 当前目录。插件目录与指纹清单走同一套解析
（MEOW_PLUGINS_DIR / MEOW_LOCK_FILE），和内核读的是同一个值。
`;

interface Parsed {
  positionals: string[];
  flags: Map<string, string | true>;
}

export function parseArgs(argv: readonly string[]): Parsed {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!token.startsWith('--')) {
      if (token.startsWith('-') && token.length > 1) flags.set(token.slice(1), true);
      else positionals.push(token);
      continue;
    }
    const body = token.slice(2);
    const eq = body.indexOf('=');
    if (eq >= 0) {
      flags.set(body.slice(0, eq), body.slice(eq + 1));
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(body, next);
      index += 1;
    } else {
      flags.set(body, true);
    }
  }
  return { positionals, flags };
}

function flagString(parsed: Parsed, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = parsed.flags.get(name);
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function flagBool(parsed: Parsed, ...names: string[]): boolean {
  return names.some((name) => parsed.flags.has(name));
}

function fail(message: string, code = 2): never {
  throw new CliError(message, code);
}

function spawnInherit(command: string, args: string[], shell = false): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', shell });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/** Windows 上 npm / npx 是 `.cmd`，必须经 shell。 */
function npmLike(command: string): { command: string; shell: boolean } {
  return process.platform === 'win32' ? { command, shell: true } : { command, shell: false };
}

async function exists(target: string): Promise<boolean> {
  return (await stat(target).catch(() => null)) !== null;
}

export async function main(argv: string[] = process.argv.slice(2), io: CliIo = {}): Promise<number> {
  const cwd = path.resolve(io.cwd ?? process.cwd());
  const out = io.stdout ?? ((text: string) => process.stdout.write(text));
  const err = io.stderr ?? ((text: string) => process.stderr.write(text));

  // 这两个是「没有子命令」的选项，parseArgs 会把它们当 flag，所以在解析前先拦一次。
  const head = argv[0];
  if (head === '--version' || head === '-v') {
    out(`${readVersion()}\n`);
    return 0;
  }
  if (head === '--help' || head === '-h') {
    out(HELP.replace('{{version}}', readVersion()));
    return 0;
  }

  const parsed = parseArgs(argv);
  const [command, sub, ...rest] = parsed.positionals;
  const root = path.resolve(cwd, flagString(parsed, 'root') ?? process.env.MEOW_ROOT ?? '.');
  const targetOptions = {
    root,
    pluginsDir: flagString(parsed, 'dir', 'plugins-dir'),
    lockFile: flagString(parsed, 'lock', 'lock-file'),
  };

  switch (command) {
    case undefined:
    case 'help':
      out(HELP.replace('{{version}}', readVersion()));
      return 0;

    case 'version':
      out(`${readVersion()}\n`);
      return 0;

    case 'new':
    case 'create': {
      if (!sub) fail('用法：meow new <id> [--dir <目录>] [--title <显示名>] [--force]');
      const result = await scaffold({
        name: sub,
        title: flagString(parsed, 'title', 'name'),
        dir: flagString(parsed, 'dir'),
        cwd,
        force: flagBool(parsed, 'force'),
        template: flagString(parsed, 'template'),
      });
      out(`已生成 ${result.id}（${result.title}）→ ${result.dir}\n`);
      out(`${result.files.length} 个文件：${result.files.join(', ')}\n\n`);
      out(
        [
          '下一步：',
          `  1. cd ${path.relative(cwd, result.dir) || '.'}`,
          '  2. npm install',
          '  3. npm test',
          `  4. meow plugin add . --root <房根>    # 装进一座小屋`,
          '',
        ].join('\n'),
      );
      return 0;
    }

    case 'plugin': {
      if (!sub) fail('用法：meow plugin add <spec> | list | remove <id>');
      const subArgs = rest;
      switch (sub) {
        case 'add': {
          const spec = subArgs[0];
          if (!spec) fail('用法：meow plugin add <目录|.tgz|npm 包名> [--yes] [--force] [--no-deps]');
          const result = await install(spec, {
            ...targetOptions,
            yes: flagBool(parsed, 'yes', 'y'),
            force: flagBool(parsed, 'force'),
            noDeps: flagBool(parsed, 'no-deps', 'skip-deps'),
            log: (line) => out(`${line}\n`),
          });
          out(`\n已装 ${result.manifest.id} ${result.manifest.version}\n`);
          out(`  目录 ${result.target}\n`);
          out(`  指纹 ${result.lockFile}（已重算）\n`);
          // 弃用窗口的提示：不拦安装，但要说清三件事——几时不再接受、为什么、以及怎么改。
          // 只写「将来会」等于没说：作者不会为一个没有日期的「将来」改插件。
          const deprecated = apiDeprecation(result.manifest.apiVersion);
          if (deprecated) {
            out(`\n！协议 v${deprecated.version} 已弃用：内核 ${deprecated.removedIn} 起不再接受它。\n`);
            out(`  ${deprecated.reason}\n`);
            out(`  升级到 apiVersion ${PLUGIN_API_VERSION} 即可，其余字段不用动。\n`);
            if (result.manifest.kind === 'agent') {
              // v1 的猫还多一件事：台词不在插件里，房主不补的话首页上是一只不说话的猫
              out('  注意：它的房间 / 招呼语 / 自我介绍要由房主在 web/cat-copy.js 里写。\n');
            }
          }
          return 0;
        }

        case 'list': {
          const result = await list(targetOptions);
          if (flagBool(parsed, 'json')) {
            out(`${JSON.stringify(result, null, 2)}\n`);
          } else {
            out(`插件目录 ${result.pluginsDir}\n`);
            out(`指纹清单 ${result.lockFile}\n`);
            if (result.plugins.length === 0) out('（还没有插件）\n');
            for (const plugin of result.plugins) {
              const mark = plugin.locked === 'match' ? '✓' : plugin.locked === 'drift' ? '✗ 与 lock 不一致' : '✗ lock 里没有';
              out(`  ${plugin.id}  ${plugin.kind}  ${plugin.version}  ${mark}\n`);
            }
          }
          if (result.problems.length > 0) {
            err(`\n！指纹有 ${result.problems.length} 个问题（启动会被拒）：\n`);
            for (const line of result.problems) err(`  - ${line}\n`);
            return 1;
          }
          return 0;
        }

        case 'remove': {
          const id = subArgs[0];
          if (!id) fail('用法：meow plugin remove <id>');
          const result = await remove(id, targetOptions);
          out(`已移除 ${result.id}（${result.dir}）\n`);
          out(`指纹 ${result.lockFile}（已重算）\n`);
          return 0;
        }

        default:
          fail(`未知子命令：meow plugin ${sub}（可用：add / list / remove）`);
      }
      return 2;
    }

    case 'doctor': {
      const result = await doctor({
        root,
        deep: flagBool(parsed, 'data'),
        pluginsDir: targetOptions.pluginsDir,
        lockFile: targetOptions.lockFile,
      });
      if (flagBool(parsed, 'json')) out(`${JSON.stringify(result, null, 2)}\n`);
      else out(`${formatDoctor(result)}\n`);
      return result.ok ? 0 : 1;
    }

    case 'dev': {
      const source = path.join(cwd, 'packages/core/src/main.ts');
      const built = path.join(cwd, 'packages/core/dist/main.js');
      if (await exists(source)) {
        const npx = npmLike('npx');
        return spawnInherit(npx.command, ['tsx', 'watch', source], npx.shell);
      }
      if (await exists(built)) return spawnInherit(process.execPath, [built]);
      fail(`没找到内核入口：${source} 或 ${built}\n在仓库根运行 meow dev，或用 npm start 跑已构建的产物。`);
      return 2;
    }

    case 'boundary': {
      const script = path.join(cwd, 'scripts/boundary-check.mjs');
      if (!(await exists(script))) fail('meow boundary 只在检出 meow-house 仓库时可用');
      return spawnInherit(process.execPath, [script]);
    }

    case 'typecheck': {
      if (!(await exists(path.join(cwd, 'tsconfig.json')))) {
        fail('meow typecheck 只在检出 meow-house 仓库时可用');
      }
      const npm = npmLike('npm');
      return spawnInherit(npm.command, ['run', 'typecheck'], npm.shell);
    }

    default:
      err(`未知子命令：${command}\n\n${HELP.replace('{{version}}', readVersion())}`);
      return 2;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url.endsWith(path.basename(process.argv[1]));

if (invokedDirectly) {
  try {
    process.exitCode = await main();
  } catch (error) {
    if (error instanceof CliError) {
      if (error.message) process.stderr.write(`${error.message}\n`);
      process.exitCode = error.exitCode;
    } else {
      process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  }
}
