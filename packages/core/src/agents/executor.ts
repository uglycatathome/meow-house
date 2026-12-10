import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { format as formatArgs } from 'node:util';
import { build } from 'esbuild';
import {
  currentBinding,
  runPromptAction,
  withRunBinding,
  type HostCall,
  type RunBinding,
} from '../../../sdk/src/index.js';
import type { ActionExecutor, ActionHandler, ActionRunHooks } from './runner.js';
import type { ResolvedAction } from './types.js';

/**
 * 进程内动作执行器。
 *
 * 老仓这条链是「esbuild 打 `run.mjs` → 子进程 + 一次性 token → 动作经 HTTP 打回内核」。
 * 这里保留前后两半，去掉中间那个进程：
 * - **还是要打包**：动作是 TS，直接 `import()` 不了；而且打包顺带把 `./fetchers.js`
 *   这类相对依赖一起收进来，动作目录可以整块搬过来。
 * - **还是要回内核**：动作只通过 `ctx` 说话，`ctx` 走运行绑定里的 `call`，
 *   这里把它接到 `app.inject()` —— 走的是**真正的内部路由**（含 io 校验、
 *   `internal.denied` 记录、角色闸），不是另写一套旁路。
 *
 * P4 换回子进程时，要改的只有 `call` 的实现（inject → fetch）和 token 的下发方式，
 * 动作代码与内部路由都不用动。
 */

const CAPTURE = Symbol.for('meow-house.console-capture');

export interface ExecutorHost {
  /** 用一次性 run token 调内部路由；`p` 是不带 `/api/internal` 前缀的路径 */
  call: HostCall;
}

export interface ScriptExecutorOptions {
  /** 打包产物落盘目录，默认 `data/.cache/actions` */
  cacheDir: string;
  /** SDK 入口，默认按本模块位置推断（dev 取 .ts，构建产物取 .js） */
  sdkEntry?: string;
}

/** 一次运行里 console.log 的输出归到当前动作，别让它串到别的运行里去。 */
function ensureConsoleCapture(): void {
  const bag = globalThis as unknown as Record<symbol, boolean | undefined>;
  if (bag[CAPTURE]) return;
  bag[CAPTURE] = true;
  const original = console.log.bind(console);
  console.log = (...args: unknown[]): void => {
    const binding = currentBinding();
    // 没有运行绑定时照常打给终端：内核自己的日志不能被吞掉
    if (!binding) {
      original(...args);
      return;
    }
    binding.stdout(formatArgs(...args));
  };
}

function resolveSdkEntry(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../../sdk/src/index.ts'),
    path.resolve(here, '../../../sdk/src/index.js'),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(`找不到 @meow-house/sdk 入口（试过 ${candidates.join(' / ')}）`);
  }
  return found;
}

/**
 * 缓存键：动作目录里所有会被打进产物的文件的「相对路径 + 大小 + mtime」。
 *
 * 不用内容哈希是因为动作目录里可能有 `runs/`、`memory/` 这类不属于代码的文件，
 * 逐字节读一遍既慢又没必要；改名 / 改大小 / 改 mtime 任何一种都足以换掉产物名，
 * 而产物名带哈希，`import()` 天然拿到新模块。
 */
async function fingerprint(dir: string): Promise<string> {
  const hash = createHash('sha1');
  async function walk(current: string, prefix: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        if (prefix === '' && (entry.name === 'runs' || entry.name === 'memory')) continue;
        await walk(path.join(current, entry.name), `${prefix}${entry.name}/`);
        continue;
      }
      if (!/\.(ts|mts|js|mjs|json)$/.test(entry.name)) continue;
      const info = await stat(path.join(current, entry.name));
      hash.update(`${prefix}${entry.name}:${info.size}:${info.mtimeMs}\n`);
    }
  }
  await walk(dir, '');
  return hash.digest('hex').slice(0, 16);
}

export class ScriptActionExecutor implements ActionExecutor {
  private readonly cacheDir: string;
  private readonly sdkEntry: string;
  private host: ExecutorHost | null = null;
  /**
   * 同一个产物正在打包时的在飞任务。
   *
   * 两只猫引用同一个动作、或同一班的两个动作撞在同一毫秒，都会对同一个 outfile
   * 同时 build：esbuild 写同一个文件、另一个 import 读到半截，会偶发
   * 「模块不存在 / 语法错」。按 outfile 去重比加全局锁精确，也不挡不同动作并发。
   */
  private readonly building = new Map<string, Promise<Record<string, unknown>>>();

  constructor(options: ScriptExecutorOptions) {
    this.cacheDir = options.cacheDir;
    this.sdkEntry = options.sdkEntry ?? resolveSdkEntry();
    ensureConsoleCapture();
  }

  /**
   * 装配末尾调用：此刻 app 已建好、内部路由已挂。
   * 不在这里直接依赖 Fastify 实例，留一层 `call`，P4 换实现时不用动执行器。
   */
  bindHost(host: ExecutorHost): void {
    this.host = host;
  }

  resolve(action: ResolvedAction): ActionHandler | null {
    if (!action.scriptPath) {
      // 只有提示词的动作用同一套 ctx 走 AI，和 `runActions` 里的分支一致
      if (!action.promptPath) return null;
      return (hooks) => this.run(action, hooks, () => runPromptAction(hooks.input));
    }
    return (hooks) =>
      this.run(action, hooks, async () => {
        const module = await this.load(action);
        const fn = module.default;
        if (typeof fn !== 'function') {
          throw new Error(`action ${action.id} 的脚本没有 default 导出函数`);
        }
        return (fn as () => unknown)();
      });
  }

  private async run(
    action: ResolvedAction,
    hooks: ActionRunHooks,
    body: () => unknown | Promise<unknown>,
  ): Promise<unknown> {
    if (!this.host) {
      // 装配漏了 bindHost 时不能假装成功：记录里要能看出是宿主没接上
      throw new Error('执行器没有接上宿主（bindHost 未调用）');
    }
    const host = this.host;
    const binding: RunBinding = {
      agentId: hooks.agentId,
      runId: hooks.runId,
      token: hooks.runToken,
      trigger: hooks.trigger,
      chain: [...hooks.chain],
      depth: hooks.depth,
      parentRunId: hooks.parentRunId,
      authorizedTargets: [...hooks.authorizedTargets],
      action: {
        id: action.id,
        name: action.name,
        index: action.index,
        room: action.room,
        params: action.params,
        io: action.io,
        ai: action.ai,
        hasPrompt: Boolean(action.promptPath),
      },
      input: hooks.input,
      stdout: (line) => hooks.log(line),
      setState: async (state) => hooks.setState(state as never),
      call: host.call,
    };
    return withRunBinding(binding, body);
  }

  /**
   * 打包并导入动作。
   *
   * `bundle: true` 是必须的：动作里 `import './fetchers.js'` 用的是**带 .js 后缀的
   * TS 相对导入**（Node 的 ESM 习惯），不打包直接 import 会找不到文件。
   * SDK 也一起打进去——里面的 `ctx` 靠 `globalThis` 上的 ALS 槽位找运行绑定，
   * 所以「打包进来的第二份副本」照样能看见内核设的绑定（见 `sdk/src/run.ts` 注释）。
   */
  private load(action: ResolvedAction): Promise<Record<string, unknown>> {
    const scriptPath = action.scriptPath!;
    const dir = path.dirname(scriptPath);
    // 每次都重新算指纹：改完脚本要能立刻生效，不能靠「进程重启」才对。
    // 指纹便宜（只 readdir + stat），而产物名带指纹，Node 的模块缓存天然按 URL 命中，
    // 没改动时同一次运行里重复 resolve 也只是 fs 走一遍 + 返回缓存模块。
    return (async () => {
      const stamp = await fingerprint(dir);
      const outDir = path.join(this.cacheDir, action.id);
      await mkdir(outDir, { recursive: true });
      const outfile = path.join(outDir, `${stamp}.mjs`);
      const inflight = this.building.get(outfile);
      if (inflight) return inflight;

      const job = (async () => {
        if (existsSync(outfile)) return (await import(pathToUrl(outfile))) as Record<string, unknown>;
        const sdkEntry = this.sdkEntry;
        const result = await build({
          entryPoints: [scriptPath],
          outfile,
          bundle: true,
          format: 'esm',
          platform: 'node',
          target: 'node20',
          logLevel: 'silent',
          // 只把 SDK 指到源码：其余依赖（node: 内置模块）由 platform: node 自动外置
          plugins: [
            {
              name: 'meow-sdk',
              setup(pluginBuild) {
                pluginBuild.onResolve({ filter: /^(@meow-house|mimi-house)\/sdk$/ }, () => ({
                  path: sdkEntry,
                }));
              },
            },
          ],
        });
        if (result.errors.length > 0) {
          throw new Error(`打包 ${action.id} 失败: ${result.errors[0]?.text ?? '未知错误'}`);
        }
        if (!existsSync(outfile)) throw new Error(`打包 ${action.id} 没有产出 ${outfile}`);
        return (await import(pathToUrl(outfile))) as Record<string, unknown>;
      })();

      this.building.set(outfile, job);
      try {
        return await job;
      } finally {
        this.building.delete(outfile);
      }
    })();
  }
}

function pathToUrl(file: string): string {
  return pathToFileURL(file).href;
}

/** 读一份动作源码（调试/测试用）：不解包，直接读原文件。 */
export async function readActionSource(action: ResolvedAction): Promise<string> {
  if (!action.scriptPath) return '';
  return readFile(action.scriptPath, 'utf8');
}
