import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'esbuild';
import type { DelivererInput, HostCall } from '@meow-house/sdk';
import { pluginMemoryError } from './quota.js';
import type { ActionExecutor, ActionHandler, ActionRunHooks } from './runner.js';
import type { CatState, ResolvedAction } from './types.js';
import type { ChildToHost, HostToChild, StartSpec } from './child/protocol.js';

/**
 * 子进程动作执行器（P4）。
 *
 * 每一步动作 = 一个独立产物 + 一个独立子进程 + 一张一次性票，串行：
 * 上一个退出才起下一个。相比 P1–P3 的进程内执行，换掉的是**在哪里跑**，
 * 动作代码、`ctx` 的形状、内部路由一行都没动。
 *
 * ## 三条链路，别混
 *
 * ```
 * 运行器 ──(hooks)──▶ 本执行器 ──spawn──▶ node harness.mjs ──import──▶ 动作产物
 *                          │                    │
 *                          │◀──── IPC ──────────┘  call / stdout / state / rss
 *                          ▼
 *                  宿主 host.call(token, path)  ──▶ app.inject() ──▶ /api/internal/*
 * ```
 *
 * - **打包**：动作是 TS，且用 `import './x.js'` 这种 Node 风格相对导入，不打包 import 不了；
 *   产物名带目录指纹，改脚本立刻换产物（Node 的模块缓存按 URL 命中）。
 * - **通信**：走 IPC，不走 HTTP。宿主不必 listen，不用占端口；票留在宿主。
 * - **闸门**：`net:` 在子进程里真拦（见 `child/netGuard.ts`），`memory:` 量的是这个
 *   子进程自己（见下）。
 *
 * ## 内存为什么终于「按插件」了
 *
 * P3 的 `memory` 量的是整个内核进程的 RSS：别的猫、日志缓冲、esbuild 都在里面，
 * 只能当粗粒度熔断。现在每个动作一个进程，宿主收子进程自报的 `rss`，取峰值去比
 * `agent.md` 的 `maxMemoryBytes`——这才是「这只插件最多 200MB」。
 *
 * ## 失败隔离
 *
 * 子进程崩（异常退出 / 被 OOM 杀 / 直接 `process.exit`）不会带走内核：
 * 这一步判失败，`onError` 决定整班停不停。步骤之间因此天然互不污染。
 */

export interface ExecutorHost {
  /** 用一次性 run token 调内部路由；`p` 是不带 `/api/internal` 前缀的路径 */
  call: HostCall;
}

export interface ScriptExecutorOptions {
  /** 打包产物落盘目录，默认 `data/.cache/actions` */
  cacheDir: string;
  /** SDK 入口，默认按本模块位置推断（dev 取 .ts，构建产物取 .js） */
  sdkEntry?: string;
  /**
   * 子进程的工作目录，默认 `process.cwd()`。
   * 有插件靠「从 cwd 往上找 package.json」定位仓库根（投资那几只），
   * 所以装配层应当把它设成房根，否则插件会按内核被启动的目录去猜。
   */
  cwd?: string;
  /**
   * 兜底强杀：等不到 `done` 也不等运行器的截止点时，最多等这么久。
   * 正常运行由运行器给的 `deadlineAt` 主导，这里只是防「宿主自己也算错」。
   */
  hardTimeoutMs?: number;
}

/** 默认兜底时限；运行器给了 deadline 就用运行器的（更早）。 */
const DEFAULT_HARD_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * 执行子进程时**宿主这一侧**要提供的东西。动作与投递器共用同一条执行路径，
 * 差别只在 `label`（报错文案的主语）与 `setState`（投递器不换猫的姿势）。
 */
interface ChildRunHooks {
  log: (line: string) => void;
  setState?: (state: CatState) => void;
  runToken: string;
  /** 截止时刻（毫秒）；0 = 不设，只靠硬超时兜底 */
  deadlineAt?: number;
  /** 0 = 不限 */
  memoryLimitBytes?: number;
  /** 报错文案的主语，如 `action rss-fetch`、`投递器 feishu` */
  label: string;
}

/** 投递器的一次执行：一条消息 + 这一条渠道的配置。 */
export interface DelivererRunOptions {
  pluginId: string;
  /** 清单 `entry` 解出来的绝对路径 */
  entryPath: string;
  /** 清单里 `net:` 的前缀（`null` = 可信、不装闸门） */
  net: string[] | null;
  runId: string;
  runToken: string;
  input: DelivererInput;
  deadlineAt: number;
  memoryLimitBytes?: number;
  log?: (line: string) => void;
}

/** 截止点到了之后再留一点余量才杀：让运行器先记下「超时」，杀进程只是收尾。 */
const KILL_GRACE_MS = 250;

/**
 * 给子进程发报文。通道已经断（子进程正好退出）时静默丢弃：
 * 那不是错误，是竞态——真正的结论由 `exit` / `done` 决定。
 */
function post(child: ChildProcess, message: HostToChild): void {
  if (!child.connected) return;
  try {
    child.send(message);
  } catch {
    // 通道刚关，忽略
  }
}

function resolveSdkEntry(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // dev（tsx 直跑源码）：packages/core/src/agents → packages/sdk/src
    path.resolve(here, '../../../sdk/src/index.ts'),
    // 构建产物：packages/core/dist/agents → packages/sdk/dist；
    // 发布后是 node_modules/@meow-house/core/dist/agents → node_modules/@meow-house/sdk/dist
    // ——两种布局的相对层级恰好一样，所以一条就够。
    path.resolve(here, '../../../sdk/dist/index.js'),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(`找不到 @meow-house/sdk 入口（试过 ${candidates.join(' / ')}）`);
  }
  return found;
}

/**
 * 引导程序的入口。dev 里是 `.ts`，构建产物里是编译后的 `.js`——
 * 两种都由 esbuild 现打成一个自包含的 `.mjs` 再交给 `node`，
 * 所以「开发能跑、`node dist/...` 跑不起来」这类问题不会在这里出现。
 */
function resolveHarnessEntry(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.join(here, 'child', 'harness.ts'), path.join(here, 'child', 'harness.js')];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(`找不到插件子进程引导程序（试过 ${candidates.join(' / ')}）`);
  }
  return found;
}

/**
 * 产物指纹：动作目录里所有会被打进产物的文件，**按内容**算（相对路径 + 字节数 + 内容）。
 *
 * P5 改成内容哈希，是为了挂载卷场景（DEV-PLAN §七：插件外挂、按 hash 增量构建）：
 * - 容器重建 / rsync 之后 mtime 变了但内容没变 → 不该重打（旧指纹会白重打一遍）；
 * - 内容改了一个字符但大小不变、mtime 又恰好落在同一毫秒 → 必须重打（旧指纹会漏）。
 *
 * 跳过 `runs/`、`memory/`、`node_modules/`、`dist/`（运行期/依赖目录，与 lock 的口径一致），
 * 否则每跑一班会换一次指纹。读这些文件很便宜（每个动作目录几十 KB），不值得为它加缓存——
 * 缓存本身就是「改完不生效」的另一个来源。
 */
async function fingerprint(dir: string): Promise<string> {
  const hash = createHash('sha1');
  async function walk(current: string, prefix: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.startsWith('.') || RUNTIME_DIRS.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full, `${prefix}${entry.name}/`);
        continue;
      }
      if (!/\.(ts|mts|js|mjs|json)$/.test(entry.name)) continue;
      const body = await readFile(full, 'utf8');
      // 长度分隔，避免「文件名拼起来正好等于另一份内容」那种碰撞
      hash.update(`${prefix}${entry.name}\u0000${body.length}\u0000${body}\u0000`);
    }
  }
  await walk(dir, '');
  return hash.digest('hex').slice(0, 16);
}

/** 运行期目录：不进指纹，也不进产物（与 `plugins/lock.ts` 的 RUNTIME_DIRS 同一口径）。 */
const RUNTIME_DIRS = new Set(['node_modules', 'dist', 'runs', 'memory']);

/**
 * 清掉同目录下不属于当前指纹的旧产物。
 *
 * 每次改插件都会多一份 `.mjs`；插件目录挂卷之后，这些产物落在 `data/.cache/`，
 * 只增不删的话卷会慢慢长胖（P4 交接里记的第一条风险）。clean 失败不影响这一步执行，
 * 最多是缓存多留一份——真正的正确性由「产物名带内容指纹」保证。
 */
async function pruneStale(outDir: string, keep: string): Promise<void> {
  let entries: string[] = [];
  try {
    entries = await readdir(outDir);
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((name) => name.endsWith('.mjs') && name !== keep)
      .map((name) => rm(path.join(outDir, name), { force: true }).catch(() => undefined)),
  );
}

/**
 * 子进程能看见的环境变量：**白名单**。
 *
 * 老仓把整个 `process.env` 传给动作进程，`MEOW_SECRET`（`*_enc` 的解密钥匙）因此
 * 落在一个只该有「这次运行」权限的进程里。现在只留运行 Node/Windows 必需的那几个，
 * 加一个标记位。要传东西给插件请走 `ctx`，不要走环境变量。
 */
function childEnv(): NodeJS.ProcessEnv {
  const keep = [
    'PATH',
    'Path',
    'SystemRoot',
    'SYSTEMROOT',
    'windir',
    'ComSpec',
    'PATHEXT',
    'TEMP',
    'TMP',
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'LANG',
    'LC_ALL',
    'TZ',
    'NUMBER_OF_PROCESSORS',
  ];
  const env: NodeJS.ProcessEnv = { MEOW_PLUGIN_PROCESS: '1' };
  for (const key of keep) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export class ScriptActionExecutor implements ActionExecutor {
  /**
   * 内存配额由本执行器在子进程里量（`runner.ts` 看到这个标记就不再量内核 RSS）。
   * 这就是 P3 留下的那个洞的封口。
   */
  readonly memoryQuota = 'plugin' as const;

  private readonly cacheDir: string;
  private readonly runtimeDir: string;
  private readonly sdkEntry: string;
  private readonly cwd: string;
  private readonly hardTimeoutMs: number;
  private host: ExecutorHost | null = null;
  /** 在飞/存活子进程：装配层 `dispose()` 时统一收尸，别留孤儿进程跑定时器。 */
  private readonly live = new Set<ChildProcess>();
  private harnessFile: string | null = null;
  private harnessJob: Promise<string> | null = null;
  /**
   * 同一个产物正在打包时的在飞任务。
   *
   * 两只猫引用同一个动作、或同一班的两个动作撞在同一毫秒，都会对同一个 outfile
   * 同时 build：esbuild 写同一个文件、另一个 import 读到半截，会偶发
   * 「模块不存在 / 语法错」。按 outfile 去重比加全局锁精确，也不挡不同动作并发。
   */
  private readonly building = new Map<string, Promise<string>>();

  constructor(options: ScriptExecutorOptions) {
    this.cacheDir = options.cacheDir;
    // 引导程序住在缓存的兄弟目录：`<data>/.cache/runtime`，与动作产物分开，
    // 免得清缓存的时候顺手把正在用的引导脚本删了
    this.runtimeDir = path.join(path.dirname(options.cacheDir), 'runtime');
    this.sdkEntry = options.sdkEntry ?? resolveSdkEntry();
    this.cwd = options.cwd ?? process.cwd();
    this.hardTimeoutMs = options.hardTimeoutMs ?? DEFAULT_HARD_TIMEOUT_MS;
  }

  /**
   * 装配末尾调用：此刻 app 已建好、内部路由已挂。
   * 执行器不认识 Fastify，只认一个 `call`，换传输层（IPC / HTTP）不用动这里。
   */
  bindHost(host: ExecutorHost): void {
    this.host = host;
  }

  /** 关屋时收尸：还活着的子进程一律杀掉，别留定时器在后台。 */
  dispose(): void {
    for (const child of this.live) {
      child.kill('SIGKILL');
    }
    this.live.clear();
  }

  resolve(action: ResolvedAction): ActionHandler | null {
    if (!action.scriptPath) {
      // 只有提示词的动作用同一套 ctx 走 AI，和 `runActions` 里的分支一致
      if (!action.promptPath) return null;
      return (hooks) => this.runOnce(action, hooks, 'prompt');
    }
    return (hooks) => this.runOnce(action, hooks, 'script');
  }

  private async runOnce(
    action: ResolvedAction,
    hooks: ActionRunHooks,
    mode: 'script' | 'prompt',
  ): Promise<unknown> {
    if (!this.host) {
      // 装配漏了 bindHost 时不能假装成功：记录里要能看出是宿主没接上
      throw new Error('执行器没有接上宿主（bindHost 未调用）');
    }
    const bundle = mode === 'script' ? await this.bundle({ id: action.id, scriptPath: action.scriptPath! }) : null;
    const harness = await this.ensureHarness();
    const spec: StartSpec = {
      bundle,
      mode,
      net: action.capabilities.netScope(),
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
      binding: {
        agentId: hooks.agentId,
        runId: hooks.runId,
        trigger: hooks.trigger,
        chain: [...hooks.chain],
        depth: hooks.depth,
        parentRunId: hooks.parentRunId,
        authorizedTargets: [...hooks.authorizedTargets],
        input: hooks.input,
      },
      memoryLimitBytes: hooks.memoryLimitBytes ?? 0,
    };
    return this.execute(harness, spec, {
      log: hooks.log,
      setState: (state) => hooks.setState(state),
      runToken: hooks.runToken,
      deadlineAt: hooks.deadlineAt,
      memoryLimitBytes: hooks.memoryLimitBytes,
      label: `action ${action.id}`,
    });
  }

  /**
   * 跑一次投递器（`kind: 'deliverer'`）。
   *
   * 与动作共用同一条执行路径——打包、net 闸门、RSS 计量、超时真杀、关屋收尸
   * 全是现成的，投递器没有理由另起一份。差别只有三点：
   * 1. 报文里带 `deliver` 入参，harness 调入口的 `default(input, ctx)`；
   * 2. 没有「动作」这个概念，`binding.action` 是 null；
   * 3. 失败沿错误名回传（`DeferredDeliveryError` 要在投递层还原成 deferred）。
   */
  async runDeliverer(options: DelivererRunOptions): Promise<void> {
    if (!this.host) {
      throw new Error('执行器没有接上宿主（bindHost 未调用）');
    }
    const bundle = await this.bundle({
      id: `deliverer-${options.pluginId}`,
      scriptPath: options.entryPath,
    });
    const harness = await this.ensureHarness();
    const spec: StartSpec = {
      bundle,
      mode: 'deliver',
      net: options.net,
      deliver: options.input,
      binding: {
        // 投递器不是「某只猫的一次运行」：agentId 用插件 id，trigger 固定 delivery，
        // 审计里因此能分清「谁在读密钥」——是投递器，不是某只猫。
        agentId: options.pluginId,
        runId: options.runId,
        trigger: 'delivery',
        chain: [],
        depth: 0,
        parentRunId: null,
        authorizedTargets: [],
        input: null,
      },
      memoryLimitBytes: options.memoryLimitBytes ?? 0,
    };
    await this.execute(harness, spec, {
      log: options.log ?? (() => undefined),
      runToken: options.runToken,
      deadlineAt: options.deadlineAt,
      memoryLimitBytes: options.memoryLimitBytes ?? 0,
      label: `投递器 ${options.pluginId}`,
    });
  }

  /** 起子进程、跑完这一步。所有异常出口都归到「这一步失败」，不往上抛成整班崩。 */
  private execute(harness: string, spec: StartSpec, hooks: ChildRunHooks): Promise<unknown> {
    const host = this.host!;
    return new Promise<unknown>((resolve, reject) => {
      const child = spawn(process.execPath, [harness], {
        cwd: this.cwd,
        env: childEnv(),
        // stdin 关掉：插件不该在等人输入，也不该把 stdin 当数据源
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      });
      this.live.add(child);

      let settled = false;
      let stderr = '';
      let peakRss = 0;
      let killedByDeadline = false;
      const timers: NodeJS.Timeout[] = [];

      const cleanup = (): void => {
        for (const timer of timers) clearTimeout(timer);
        timers.length = 0;
        this.live.delete(child);
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      };

      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      const succeed = (value: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const stderrNote = (): string => {
        const text = stderr.trim();
        if (!text) return '';
        const tail = text.length > 600 ? `…${text.slice(-600)}` : text;
        return `（stderr：${tail}）`;
      };

      // 子进程自己的 stdout：动作里 `console.log` 与 `process.stdout.write` 都到这里，
      // 与 IPC 那条「结构化 stdout」同归运行记录的「标准输出」。
      // 必须按行缓冲再发：一行的字节可能被切成两块，直接 push 会把一句话拆成两行
      // （运行记录的摘要取最后一行，被拆断就成半句）。
      let stdoutRest = '';
      const flushStdout = (final: boolean): void => {
        const parts = stdoutRest.split(/\r?\n/);
        const rest = final ? '' : (parts.pop() ?? '');
        for (const line of parts) {
          if (line.trim().length > 0) hooks.log(line);
        }
        stdoutRest = rest;
      };
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdoutRest += chunk;
        flushStdout(false);
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderr = `${stderr}${chunk}`;
        if (stderr.length > 8192) stderr = stderr.slice(-8192);
      });

      child.on('error', (error) => fail(new Error(`插件子进程起不来: ${error.message}`)));

      // `close` 在 stdio 全关之后才来（`exit` 可能更早），这里补最后一截没换行的输出
      child.on('close', () => flushStdout(true));

      child.on('exit', (code, signal) => {
        if (settled) return;
        if (killedByDeadline) {
          // 运行器那边已经记了「超时」，这里只是收尸
          fail(new Error(`${hooks.label} 超时，插件子进程已被终止`));
          return;
        }
        fail(
          new Error(
            `${hooks.label} 的插件子进程异常退出（code ${String(code)}, signal ${String(signal)}）${stderrNote()}`,
          ),
        );
      });

      child.on('message', (raw: unknown) => {
        const message = raw as ChildToHost;
        if (settled) return;
        switch (message?.t) {
          case 'stdout':
            hooks.log(message.line);
            return;
          case 'state':
            hooks.setState?.(message.state as CatState);
            return;
          case 'rss': {
            peakRss = Math.max(peakRss, message.bytes);
            const limit = spec.memoryLimitBytes;
            if (limit > 0 && message.bytes > limit) {
              // 主动杀掉，而不是等它自己跑完：内存配额的意义就是「现在打住」
              child.kill('SIGKILL');
              fail(pluginMemoryError(peakRss, limit));
            }
            return;
          }
          case 'call': {
            const id = message.id;
            void host
              .call(hooks.runToken, message.path, {
                ...(message.method ? { method: message.method } : {}),
                ...(message.body === undefined ? {} : { body: message.body }),
              })
              .then(
                (value) => {
                  if (!settled) post(child, { t: 'call-result', id, ok: true, value });
                },
                (error: unknown) => {
                  if (!settled) {
                    post(child, {
                      t: 'call-result',
                      id,
                      ok: false,
                      error: error instanceof Error ? error.message : String(error),
                    });
                  }
                },
              );
            return;
          }
          case 'done':
            if (message.ok) succeed(message.value);
            else {
              const detail = stderrNote();
              const text = detail ? `${message.error.message}${detail}` : message.error.message;
              const error = new Error(text);
              // 错误名要过桥：投递器抛 DeferredDeliveryError 时，宿主必须认出
              // 「这只是暂时发不出去」，否则一次额度问题就会烧掉三次重试
              if (message.error.name) error.name = message.error.name;
              fail(error);
            }
            return;
          default:
            return;
        }
      });

      // 截止点：运行器会在同一时刻判「超时」，这里晚一点点动手，
      // 让状态记成 timeout 而不是把超时算成 onError 能吞掉的一次普通失败
      const deadline = hooks.deadlineAt ?? 0;
      const hard = Date.now() + this.hardTimeoutMs;
      const killAt = deadline > 0 ? Math.min(deadline + KILL_GRACE_MS, hard) : hard;
      const timer = setTimeout(() => {
        killedByDeadline = true;
        child.kill('SIGKILL');
      }, Math.max(killAt - Date.now(), 0));
      timer.unref?.();
      timers.push(timer);

      post(child, { t: 'start', spec });
    });
  }

  /**
   * 打包动作（同一份产物只打一次）。
   *
   * `bundle: true` 是必须的：动作里 `import './fetchers.js'` 用的是**带 .js 后缀的
   * TS 相对导入**（Node 的 ESM 习惯），不打包直接 import 会找不到文件。
   * SDK 也一起打进去——里面的 `ctx` 靠 `globalThis` 上的 ALS 槽位找运行绑定，
   * 所以「打包进来的第二份副本」照样能看见引导程序设的绑定。
   */
  private bundle(target: { id: string; scriptPath: string }): Promise<string> {
    const scriptPath = target.scriptPath;
    const dir = path.dirname(scriptPath);
    // 每次都重新算指纹：改完脚本要能立刻生效，不能靠「进程重启」才对。
    // 指纹便宜（只 readdir + stat），而产物名带指纹，没改动时只是 fs 走一遍。
    return (async () => {
      const stamp = await fingerprint(dir);
      const outDir = path.join(this.cacheDir, target.id);
      await mkdir(outDir, { recursive: true });
      const outfile = path.join(outDir, `${stamp}.mjs`);
      const inflight = this.building.get(outfile);
      if (inflight) return inflight;

      const job = (async () => {
        if (!existsSync(outfile)) {
          const result = await build({
            entryPoints: [scriptPath],
            outfile,
            bundle: true,
            format: 'esm',
            platform: 'node',
            target: 'node20',
            logLevel: 'silent',
            // 只把 SDK 指到源码：其余依赖（node: 内置模块）由 platform: node 自动外置
            plugins: [this.sdkPlugin()],
          });
          if (result.errors.length > 0) {
            throw new Error(`打包 ${target.id} 失败: ${result.errors[0]?.text ?? '未知错误'}`);
          }
          if (!existsSync(outfile)) throw new Error(`打包 ${target.id} 没有产出 ${outfile}`);
        }
        // 新产物落盘之后才清理旧的：先删后建会让并发的那一步读到空目录
        await pruneStale(outDir, path.basename(outfile));
        return outfile;
      })();

      this.building.set(outfile, job);
      try {
        return await job;
      } finally {
        this.building.delete(outfile);
      }
    })();
  }

  /**
   * 引导程序打包（每次进程启动只打一次）。
   *
   * 为什么也要打包：引导程序 import 的是同一份 SDK 源码，`node` 直接跑 `.ts`
   * 在旧版本 Node 上会失败；打成一个 `.mjs` 之后 dev 与 dist 走同一条路。
   *
   * 指纹要覆盖**它真正打进去的东西**：自身目录（harness / protocol / netGuard）
   * 加整个 SDK 源码目录。只取 SDK 入口的 mtime 会漏掉「改了 `ctx.ts` 不生效」——
   * 入口文件的 mtime 没变，产物名却一样。
   */
  private ensureHarness(): Promise<string> {
    if (this.harnessFile) return Promise.resolve(this.harnessFile);
    if (this.harnessJob) return this.harnessJob;
    this.harnessJob = (async () => {
      const entry = resolveHarnessEntry();
      const [own, sdk] = await Promise.all([
        fingerprint(path.dirname(entry)),
        fingerprint(path.dirname(this.sdkEntry)),
      ]);
      const stamp = `${own}${sdk}`.slice(0, 16);
      await mkdir(this.runtimeDir, { recursive: true });
      const outfile = path.join(this.runtimeDir, `harness-${stamp}.mjs`);
      if (!existsSync(outfile)) {
        const result = await build({
          entryPoints: [entry],
          outfile,
          bundle: true,
          format: 'esm',
          platform: 'node',
          target: 'node20',
          logLevel: 'silent',
          plugins: [this.sdkPlugin()],
        });
        if (result.errors.length > 0) {
          throw new Error(`打包插件引导程序失败: ${result.errors[0]?.text ?? '未知错误'}`);
        }
      }
      this.harnessFile = outfile;
      // 引导程序同样只留当前指纹这一份：改 SDK 会换指纹，旧的不清就一路攒下去
      await pruneStale(this.runtimeDir, path.basename(outfile));
      return outfile;
    })();
    void this.harnessJob.catch(() => {
      // 失败要能重试（比如磁盘满了一下），别把坏结果缓存成永久状态
      this.harnessJob = null;
    });
    return this.harnessJob;
  }

  private sdkPlugin(): Plugin {
    const sdkEntry = this.sdkEntry;
    return {
      name: 'meow-sdk',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^(@meow-house|mimi-house)\/sdk$/ }, () => ({ path: sdkEntry }));
      },
    };
  }
}

/**
 * 读一份动作源码（调试/测试用）：不解包，直接读原文件。
 * 注意它读的是**源码**，不是子进程实际加载的产物——产物在 `data/.cache/actions` 下。
 */
export async function readActionSource(action: ResolvedAction): Promise<string> {
  if (!action.scriptPath) return '';
  return readFile(action.scriptPath, 'utf8');
}
