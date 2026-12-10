import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * 运行绑定：动作脚本能看到的「这次运行」的全部信息。
 *
 * 为什么不用 `process.env`（老仓的做法）：老仓每个动作是一个子进程，`MIMI_TOKEN`
 * 之类的环境变量天然按进程隔离。现在动作在内核进程里跑，环境变量是全局的，
 * 两只猫同时跑就会互相看到对方的 token。改成 AsyncLocalStorage：并发时各走各的栈。
 *
 * 为什么要挂在 `globalThis` 上：动作会被 esbuild 打成独立产物，打进包里的 SDK
 * 是**另一份模块实例**。模块级的 `const als = new AsyncLocalStorage()` 在两边是
 * 两个对象（`run()` 在 A 里设、`getStore()` 在 B 里读，读不到）。用
 * `Symbol.for()` 取同一个槽位，两份副本才共享同一个 ALS。
 */
const SLOT = Symbol.for('meow-house.run-binding');

export interface HostCallOptions {
  method?: 'GET' | 'POST' | 'PUT';
  body?: unknown;
}

/** 宿主调用：`path` 是不带 `/api/internal` 前缀的内部接口路径。 */
export type HostCall = (token: string, path: string, options?: HostCallOptions) => Promise<unknown>;

export interface RunActionInfo {
  id: string;
  name: string;
  index: number;
  room: string;
  params: Record<string, unknown>;
  io: { read: string[]; write: string[] };
  ai: { provider: string; model: string; temperature: number; maxTokens?: number };
  hasPrompt: boolean;
}

export interface RunBinding {
  agentId: string;
  runId: string;
  /** 本次运行的一次性票（内部接口用），运行结束即失效 */
  token: string;
  trigger: string;
  chain: string[];
  depth: number;
  parentRunId: string | null;
  authorizedTargets: string[];
  /** 正在执行的那一步；提示词动作在调 AI 时也用得上 */
  action: RunActionInfo | null;
  input: unknown;
  /** 动作里的 console.log 落到这里，进运行记录的「标准输出」段 */
  stdout: (line: string) => void;
  setState: (state: string) => Promise<void>;
  call: HostCall;
}

interface Slot {
  storage: AsyncLocalStorage<RunBinding>;
}

function slot(): Slot {
  const bag = globalThis as unknown as Record<symbol, Slot | undefined>;
  if (!bag[SLOT]) bag[SLOT] = { storage: new AsyncLocalStorage<RunBinding>() };
  return bag[SLOT]!;
}

/** 内核侧：在绑定下执行动作。同步/异步都吃。 */
export function withRunBinding<T>(binding: RunBinding, fn: () => T): T {
  return slot().storage.run(binding, fn);
}

/** 动作侧：取当前绑定；不在运行器里调用时返回 null（错误信息在 ctx 里给）。 */
export function currentBinding(): RunBinding | null {
  return slot().storage.getStore() ?? null;
}
