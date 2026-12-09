export interface InternalEvent {
  name: string;
  at: string;
  payload: Record<string, unknown>;
}

export type InternalEventHandler = (event: InternalEvent) => void;

/**
 * 进程内事件总线（同步派发）。
 *
 * 用途：一句话广播「某只猫跑完了」「投递失败了」，让日志、SSE、健康检查各自订阅，
 * 而不是让业务代码直接去调它们。**不做持久化、不做重放**——进程重启就没了，
 * 要留痕请自己写日志。
 *
 * 同步派发是有意的：订阅者抛错只影响它自己（下面吞掉），不会让 emitters 的
 * try/catch 逻辑变形。别在这里 await，异步订阅者自己 fire-and-forget。
 */
export class EventBus {
  private readonly handlers = new Map<string, Set<InternalEventHandler>>();

  /** 返回取消订阅函数。 */
  on(name: string, handler: InternalEventHandler): () => void {
    const set = this.handlers.get(name) ?? new Set<InternalEventHandler>();
    set.add(handler);
    this.handlers.set(name, set);
    return () => {
      set.delete(handler);
    };
  }

  emit(name: string, payload: Record<string, unknown> = {}): void {
    const event: InternalEvent = { name, at: new Date().toISOString(), payload };
    // 复制一份再遍历：订阅者在回调里取消订阅不会打乱本次迭代
    for (const handler of [...(this.handlers.get(name) ?? [])]) {
      try {
        handler(event);
      } catch {
        // 单个订阅者失败不影响其他订阅者
      }
    }
  }

  /** 当前某类事件的订阅者数量。用于测试与排障，不要拿它做业务判断。 */
  listenerCount(name?: string): number {
    if (name) return this.handlers.get(name)?.size ?? 0;
    let total = 0;
    for (const set of this.handlers.values()) total += set.size;
    return total;
  }
}
