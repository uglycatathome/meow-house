import { randomBytes } from 'node:crypto';
import { RunQuota } from '../agents/quota.js';
import type { RunContext, RunContextStore } from '../agents/runContext.js';
import type { DelivererRunOptions } from '../agents/executor.js';
import type { ResolvedDeliverer } from '../config/deliverers.js';
import type { DelivererRegistry } from '../plugins/deliverers.js';
import { DeliveryDeferredError } from './outbox.js';
import type { Message } from './senders.js';

/**
 * 投递器插件的一次发送。
 *
 * 位置在「投递队列」与「插件子进程」之间：上面只认 `send(deliverer, target, message)`
 * 这一个动作，下面负责三件宿主该管的事：
 *
 * 1. **身份**：为这次投递注册一张最短命的运行上下文（token 只活到发送结束），
 *    插件里的 `ctx.secret('…')` 因此走的是现成的权限闸门与 `secret.read` 审计，
 *    密钥不必先写进配置文件再传给子进程；
 * 2. **配额**：30 秒截止（渠道慢不能拖住整班邮差）、子进程 RSS 上限 128MB；
 * 3. **失败语义**：子进程里的 `DeferredDeliveryError` 还原成投递层的 deferred
 *    （额度用完不算一次失败，不烧重试次数），其余错误原样抛给 outbox 去重试。
 *
 * 插件 stdout 不进日志（会淹掉 queue 的审计），只在失败时取最后几行附在错误里——
 * 「为什么发不出去」这句话必须留在 outbox 的那封信上。
 */

/** 一次投递最多等多久。渠道慢是渠道的事，不该把整班邮差堵在这里。 */
export const DELIVERER_TIMEOUT_SEC = 30;

/** 投递器子进程的 RSS 上限：比动作宽松（邮件客户端会吃内存），但仍然有上限。 */
export const DELIVERER_MEMORY_LIMIT_BYTES = 128 * 1024 * 1024;

/** 配置里 `type: 'plugin'` 的渠道（已解密，`options` 是非密钥配置）。 */
export type PluginDeliverer = Extract<ResolvedDeliverer, { type: 'plugin' }>;

/** 执行器只暴露一个方法：测试里可以塞一个假执行器，不必真起子进程。 */
export interface DelivererExecutorPort {
  runDeliverer(options: DelivererRunOptions): Promise<void>;
}

export interface PluginDeliveryRunnerOptions {
  registry: DelivererRegistry;
  executor: DelivererExecutorPort;
  /** 投递器读密钥时的身份与审计都靠它 */
  runCtx: RunContextStore;
  now?: () => Date;
}

export class PluginDeliveryRunner {
  constructor(private readonly opts: PluginDeliveryRunnerOptions) {}

  async send(deliverer: PluginDeliverer, target: string, message: Message): Promise<void> {
    const plugin = this.opts.registry.get(deliverer.plugin);
    if (!plugin) {
      const installed = this.opts.registry.list().map((item) => item.id);
      throw new Error(
        `渠道 ${deliverer.id} 指向的投递器插件 ${deliverer.plugin} 没有安装` +
          `（已装：${installed.length > 0 ? installed.join(' / ') : '一个都没有'}）`,
      );
    }
    if (plugin.requiresTarget && target.trim().length === 0) {
      throw new Error(`渠道 ${deliverer.id}（${plugin.id}）需要收件地址，但配置里的 target 是空的`);
    }

    const now = (this.opts.now ?? (() => new Date()))();
    const startedAt = now.toISOString();
    const deadlineAt = now.getTime() + DELIVERER_TIMEOUT_SEC * 1000;
    const runId = `deliver-${deliverer.id}-${now.getTime().toString(36)}`;
    const token = randomBytes(16).toString('hex');
    const quota = new RunQuota({
      limits: {
        timeoutSec: DELIVERER_TIMEOUT_SEC,
        maxTokens: 0,
        maxOutputBytes: 0,
        maxMemoryBytes: DELIVERER_MEMORY_LIMIT_BYTES,
      },
      deadlineAt,
    });
    const context: RunContext = {
      runId,
      // 「谁在读这把钥匙」要答得出来：投递器的身份是插件，不是某只猫
      agentId: `deliverer:${plugin.id}`,
      agentIo: { read: [], write: [] },
      agentCapabilities: plugin.capabilities,
      quota,
      ai: { provider: '', model: '', temperature: 0 },
      actions: [],
      currentIndex: null,
      usage: { prompt: 0, completion: 0 },
      startedAt,
      chain: [],
      depth: 0,
      parentRunId: null,
      // 投递不是猫的运行，但 TriggerType 是运行记录的口径；用 event 表示「由外部事件推进」
      trigger: 'event',
      input: null,
      authorizedTargets: [],
    };
    this.opts.runCtx.register(token, context);

    const lines: string[] = [];
    try {
      await this.opts.executor.runDeliverer({
        pluginId: plugin.id,
        entryPath: plugin.entryPath,
        // 闸门按清单装：没声明 net 的投递器一个出口都没有
        net: plugin.capabilities.netScope(),
        runId,
        runToken: token,
        input: {
          title: message.title,
          markdown: message.markdown,
          target,
          options: deliverer.options,
        },
        deadlineAt,
        memoryLimitBytes: DELIVERER_MEMORY_LIMIT_BYTES,
        log: (line) => {
          // 留最后 20 行够定位问题了：投递器不是长任务，正常不会刷屏
          if (lines.length >= 20) lines.shift();
          lines.push(line);
        },
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const tail = lines.length > 0 ? `（插件输出：${lines.slice(-3).join(' | ')}）` : '';
      if (error instanceof Error && error.name === 'DeferredDeliveryError') {
        throw new DeliveryDeferredError(`${detail}${tail}`);
      }
      throw new Error(`${detail}${tail}`);
    } finally {
      this.opts.runCtx.finish(token);
    }
  }
}
