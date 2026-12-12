/**
 * 投递器插件的入口契约（`kind: 'deliverer'`，apiVersion 2）。
 *
 * 一个投递器只回答一件事：**这条消息发出去了吗**。答案有三种，内核按它决定
 * 队列里那一封怎么走（`packages/core/src/delivery/outbox.ts` 的三态）：
 *
 * | 你的做法 | 内核的理解 | 队列结果 |
 * | --- | --- | --- |
 * | 正常返回 | 发送成功 | 移进 `data/sent` |
 * | 抛普通 `Error` | 本次失败，可以重试 | 留在队列、`attempts + 1`，最多 3 次 |
 * | 抛 {@link DeferredDeliveryError} | 渠道暂时不可用（额度用完、被限流） | 留在队列、**`attempts` 不动**，等下一班 |
 *
 * 第三种是必须分开的：把「今天额度用完」记成失败，三次之后这一封就永久丢了。
 * 判断标准是「过一会儿自己会好吗」——会，用 deferred；不会（地址写错、密钥失效），抛普通错误。
 */

/** 交给投递器的一条消息。正文是已经排好版的 markdown，别再二次加工。 */
export interface DelivererInput {
  title: string;
  /** 邮件 / 推送正文（markdown）。渠道不支持 markdown 时由插件自己降级成纯文本。 */
  markdown: string;
  /**
   * 收件地址（邮箱、群 id、手机号……）。语义由插件定义。
   * 清单里写 `deliverer.requiresTarget: false` 的渠道，这里可能是空串。
   */
  target: string;
  /**
   * `config/deliverers.md` 里这一条渠道的 `options`，原样传入（只含非密钥配置）。
   *
   * **密钥不要放这里**：`options` 是明文落盘的。要密钥请用 `ctx.secret('<名字>')`，
   * 房主在控制台「插件密钥」页登记，审计里能看到读过哪一把。
   */
  options: Record<string, string>;
}

/**
 * 投递器能用的宿主能力。**刻意只有两项**：
 *
 * 投递器处在「已经生成好内容、只差送出去」的位置上，让它读写数据或调模型，
 * 就等于给了它改写订阅内容的机会——那不是投递渠道该做的事。
 * 需要联网请照常 `fetch`，并在清单里声明 `net:`。
 */
export interface DelivererContext {
  /** 打一行日志（进内核日志，不进消息正文）。别把密钥打进来。 */
  log(line: string): void;
  /** 读一把房主登记的密钥（清单里要有 `secret:<名字>`）。 */
  secret(name: string): Promise<string>;
}

/** 入口模块的默认导出。 */
export type DelivererHandler = (input: DelivererInput, ctx: DelivererContext) => Promise<void> | void;

/**
 * 渠道暂时不可用：额度用完、被限流、对方维护中。
 *
 * 抛它不会消耗重试次数（`attempts` 保持原值），下一次投递窗口会再试。
 * 用法：`throw new DeferredDeliveryError('今日额度已用完')`。
 */
export class DeferredDeliveryError extends Error {
  /** 跨进程边界的标记：子进程只回传错误名，宿主据此还原成投递层的 deferred。 */
  readonly deferred = true;

  constructor(message: string) {
    super(message);
    this.name = 'DeferredDeliveryError';
  }
}
