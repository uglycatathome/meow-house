import { pathToFileURL } from 'node:url';
import {
  runPromptAction,
  withRunBinding,
  type DelivererContext,
  type RunBinding,
} from '@meow-house/sdk';
import { compileNetScope, installNetGuard } from './netGuard.js';
import type { ChildToHost, HostToChild, StartSpec } from './protocol.js';

/**
 * 插件子进程的引导程序（每个动作一次运行 = 一个进程）。
 *
 * 它的职责只有四件：
 * 1. 收 `start` 报文，装联网闸门，**再** `import()` 动作产物；
 * 2. 把 `ctx` 需要的东西接回宿主：`call` → IPC、`console.log` → 运行记录、
 *    `setState` → 房里的姿势；
 * 3. 定时自报 RSS，宿主据此做**按插件**的内存计量；
 * 4. 把结果/异常原样（含栈）报回去。
 *
 * 不做的事：不读环境变量、不读命令行参数、不自己决定权限。三样都从 `start` 里拿，
 * 这样「同一份产物 + 同一份报文 = 同一行为」，也方便测试直接构造报文。
 *
 * 本文件被 esbuild 打成 `<data>/.cache/runtime/harness-<指纹>.mjs` 再 `node` 起来，
 * 所以它在 dev（tsx）与 dist（编译产物）里是**同一份**，不存在「开发能跑、构建后跑不了」。
 */

const RSS_INTERVAL_MS = 200;

/** 等宿主回话的调用：id → 回填 */
const pending = new Map<number, { ok: (value: unknown) => void; fail: (error: Error) => void }>();
let callSeq = 0;

function send(message: ChildToHost, done?: () => void): void {
  if (!process.send) {
    done?.();
    return;
  }
  try {
    process.send(message, undefined, {}, (error) => {
      if (error) {
        // 宿主没了就没必要继续跑：动作拿不到数据，继续只会写出一堆假成功
        process.exit(1);
      }
      done?.();
    });
  } catch {
    done?.();
  }
}

function hostCall(_token: string, path: string, options?: { method?: string; body?: unknown }): Promise<unknown> {
  const id = (callSeq += 1);
  return new Promise<unknown>((resolve, reject) => {
    pending.set(id, { ok: resolve, fail: reject });
    send({
      t: 'call',
      id,
      path,
      ...(options?.method ? { method: options.method as 'GET' | 'POST' | 'PUT' } : {}),
      ...(options?.body === undefined ? {} : { body: options.body }),
    });
  });
}

async function execute(spec: StartSpec): Promise<unknown> {
  const binding: RunBinding = {
    agentId: spec.binding.agentId,
    runId: spec.binding.runId,
    // 一次性票留在宿主那一侧：子进程发请求、宿主贴票。这里留空是**有意的**，
    // 免得一个跑飞的插件把票写进日志或带到下一次运行里。
    token: '',
    trigger: spec.binding.trigger,
    chain: spec.binding.chain,
    depth: spec.binding.depth,
    parentRunId: spec.binding.parentRunId,
    authorizedTargets: spec.binding.authorizedTargets,
    action: spec.action ?? null,
    input: spec.binding.input,
    stdout: (line: string) => send({ t: 'stdout', line }),
    setState: async (state: string) => {
      send({ t: 'state', state });
    },
    call: hostCall,
  };

  return withRunBinding(binding, async () => {
    if (spec.mode === 'prompt') {
      // 只有提示词的动作：和内核里跑提示词走同一条 SDK 分支
      return runPromptAction(spec.binding.input);
    }
    if (!spec.bundle) throw new Error(`action ${spec.action?.id ?? spec.binding.agentId} 没有可加载的产物`);
    const module = (await import(pathToFileURL(spec.bundle).href)) as { default?: unknown };
    const fn = module.default;
    if (typeof fn !== 'function') {
      const what = spec.mode === 'deliver' ? '投递器' : `action ${spec.action?.id ?? ''}`;
      throw new Error(`${what} 的入口没有 default 导出函数`);
    }
    if (spec.mode === 'deliver') {
      // 投递器拿到的是**一个窄 ctx**：只有日志与密钥。
      // 它已经有成品消息了，再给它 data / ai 只会让它去改内容。
      const ctx: DelivererContext = {
        log: (line: string) => send({ t: 'stdout', line: String(line ?? '') }),
        secret: async (name: string) => {
          const result = (await hostCall('', `/secret/${encodeURIComponent(name)}`)) as { secret?: string };
          return String(result?.secret ?? '');
        },
      };
      await (fn as (input: unknown, context: DelivererContext) => Promise<void> | void)(
        spec.deliver ?? { title: '', markdown: '', target: '', options: {} },
        ctx,
      );
      return;
    }
    return (fn as () => unknown)();
  });
}

/**
 * 把错误写成一句能定位的话。
 *
 * `fetch` 失败时 Node 只给一句 `fetch failed`，真正的原因（拒绝连接、闸门拦下、
 * DNS 出错）在 `error.cause` 里。不把 cause 带回去，宿主看到的就只有三个字，
 * 排障时只能猜——所以这里往下追两层。
 */
function describeError(error: unknown): string {
  const err = error instanceof Error ? error : new Error(String(error));
  const parts: string[] = [err.message];
  let cause: unknown = (err as { cause?: unknown }).cause;
  for (let depth = 0; depth < 2 && cause; depth += 1) {
    const text = cause instanceof Error ? cause.message : String(cause);
    if (text) parts.push(`原因：${text}`);
    cause = cause instanceof Error ? (cause as { cause?: unknown }).cause : undefined;
  }
  return parts.join('；');
}

function report(spec: StartSpec): void {
  const rss = setInterval(() => {
    send({ t: 'rss', bytes: process.memoryUsage().rss });
  }, RSS_INTERVAL_MS);
  rss.unref?.();
  send({ t: 'rss', bytes: process.memoryUsage().rss });

  execute(spec).then(
    (value) => {
      clearInterval(rss);
      send({ t: 'done', ok: true, value }, () => process.exit(0));
    },
    (error: unknown) => {
      clearInterval(rss);
      const err = error instanceof Error ? error : new Error(String(error));
      send(
        {
          t: 'done',
          ok: false,
          error: {
            message: describeError(err),
            // 错误名要原样带回去：投递器靠 `DeferredDeliveryError` 区分「暂时发不出」与「发失败」
            name: err.name,
            ...(err.stack ? { stack: err.stack } : {}),
          },
        },
        () => process.exit(1),
      );
    },
  );
}

process.on('message', (raw: unknown) => {
  const message = raw as HostToChild;
  if (message?.t === 'call-result') {
    const slot = pending.get(message.id);
    if (!slot) return;
    pending.delete(message.id);
    if (message.ok) slot.ok(message.value);
    else slot.fail(new Error(message.error));
    return;
  }
  if (message?.t === 'start') {
    // 闸门必须在 import 之前装：动作目录的模块级代码会在 import 那一刻就跑
    installNetGuard(compileNetScope(message.spec.net));
    report(message.spec);
  }
});

// 宿主断开（被强杀 / 宿主进程退出）：立刻结束，别留孤儿进程在后台跑定时器
process.on('disconnect', () => process.exit(0));

// 动作里的异步异常不该变成「进程无声退出」：报一句话再走，运行记录里才有线索
process.on('uncaughtException', (error) => {
  send({ t: 'done', ok: false, error: { message: `插件进程未捕获异常：${error.message}` } }, () => process.exit(1));
});
process.on('unhandledRejection', (reason) => {
  const message = reason instanceof Error ? reason.message : String(reason);
  send({ t: 'done', ok: false, error: { message: `插件进程未处理的 Promise 拒绝：${message}` } }, () =>
    process.exit(1),
  );
});
