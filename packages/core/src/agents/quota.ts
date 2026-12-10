import type { AgentMetaV3, RunUsage } from './types.js';

/**
 * 四类配额的执行点。
 *
 * `timeout / tokens / outputBytes / memory` 各自在**动作边界**上判，超限只挂当前这一步，
 * 由 `onError` 决定继续还是中止整班——这是「一只猫跑飞不该拖垮整班」的落点。
 *
 * 一个必须说清的局限：**进程内运行时，`memory` 量的是整个内核进程的 RSS**。
 * 内核自己、别的猫、日志缓冲都在里面，所以它只能当粗粒度熔断（>1GB 就说明有东西
 * 漏了），不能当「这只插件最多用 200MB」的隔离。真正的按插件计量要等 P4 的独立子进程，
 * 届时把 `rss()` 换成读子进程的 `peakRss`，这个类不用改。
 */

export type QuotaKind = 'timeout' | 'tokens' | 'outputBytes' | 'memory';

export interface QuotaLimits {
  timeoutSec: number;
  /** 本次运行的 token 总量上限；0 = 不限。 */
  maxTokens: number;
  /** 单步输出的字节上限；0 = 不限。默认 8MB（老仓就是这个数）。 */
  maxOutputBytes: number;
  /** 进程 RSS 上限；0 = 不限。见文件头的局限说明。 */
  maxMemoryBytes: number;
}

export const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export function quotaLimitsOf(limits: AgentMetaV3['limits']): QuotaLimits {
  return {
    timeoutSec: Math.max(limits.timeoutSec, 1),
    maxTokens: Math.max(limits.maxTokens ?? 0, 0),
    maxOutputBytes: limits.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
    maxMemoryBytes: Math.max(limits.maxMemoryBytes ?? 0, 0),
  };
}

export class QuotaExceededError extends Error {
  /** 配额用尽是「暂时不行」，不是「你没权限」：429 而不是 403（防止混进越权统计）。 */
  readonly statusCode = 429;

  constructor(
    readonly kind: QuotaKind,
    readonly used: number,
    readonly limit: number,
    detail: string,
  ) {
    super(`配额超限（${kind}）：${detail}`);
    this.name = 'QuotaExceededError';
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

export interface RunQuotaOptions {
  limits: QuotaLimits;
  /** 截止时刻（毫秒）。运行器算好传进来，便于测试注入。 */
  deadlineAt: number;
  now?: () => number;
  /** 读当前 RSS；P4 换成子进程的用量。 */
  rss?: () => number;
}

export class RunQuota {
  readonly limits: QuotaLimits;
  readonly deadlineAt: number;
  private readonly clock: () => number;
  private readonly readRss: () => number;

  constructor(opts: RunQuotaOptions) {
    this.limits = opts.limits;
    this.deadlineAt = opts.deadlineAt;
    this.clock = opts.now ?? (() => Date.now());
    this.readRss = opts.rss ?? (() => process.memoryUsage().rss);
  }

  /** 还剩多少毫秒；已过期则为 0。 */
  remainingMs(): number {
    return Math.max(this.deadlineAt - this.clock(), 0);
  }

  /** 超时错误。老仓的报错文案是「超时（>30s）」，保留它——运维靠这个串搜日志。 */
  timeoutError(): QuotaExceededError {
    return new QuotaExceededError(
      'timeout',
      Math.round(Math.max(this.clock() - this.deadlineAt, 0) / 1000),
      this.limits.timeoutSec,
      `超时（>${this.limits.timeoutSec}s；整班共用一个预算，不是每步一个）`,
    );
  }

  assertTimeout(): void {
    if (this.clock() < this.deadlineAt) return;
    throw this.timeoutError();
  }

  /**
   * token 预算按**整次运行**算：一次运行里多个动作各调几次模型，累加才是这只猫的消耗。
   * 判在调用之前——超了就不该再发请求，而不是先花掉再报错。
   */
  assertTokens(usage: RunUsage): void {
    if (this.limits.maxTokens <= 0) return;
    const used = usage.prompt + usage.completion;
    if (used < this.limits.maxTokens) return;
    throw new QuotaExceededError(
      'tokens',
      used,
      this.limits.maxTokens,
      `本次运行已用 ${used} token（prompt ${usage.prompt} + completion ${usage.completion}），上限 ${this.limits.maxTokens}`,
    );
  }

  assertOutput(bytes: number): void {
    if (this.limits.maxOutputBytes <= 0) return;
    if (bytes <= this.limits.maxOutputBytes) return;
    throw new QuotaExceededError(
      'outputBytes',
      bytes,
      this.limits.maxOutputBytes,
      `本步输出 ${formatBytes(bytes)}，上限 ${formatBytes(this.limits.maxOutputBytes)}`,
    );
  }

  assertMemory(): void {
    if (this.limits.maxMemoryBytes <= 0) return;
    const rss = this.readRss();
    if (rss <= this.limits.maxMemoryBytes) return;
    throw new QuotaExceededError(
      'memory',
      rss,
      this.limits.maxMemoryBytes,
      `进程 RSS ${formatBytes(rss)}，上限 ${formatBytes(this.limits.maxMemoryBytes)}（进程内运行时量的是整个内核）`,
    );
  }
}
