import type { Role } from '../auth/types.js';

export interface SseEvent {
  type: string;
  at: string;
  data: Record<string, unknown>;
}

export interface SseClient {
  userId: string;
  role: Role;
  send: (event: SseEvent) => void;
}

/**
 * 进程内 SSE 广播。
 *
 * 只有一条规则值得记住：**`adminOnly` 在发布端判定，不在订阅端过滤**。
 * 因为订阅端拿到的是已经序列化的字符串，漏一次判断就整条管理信息发给了访客。
 *
 * 同时它就是调度与运行器要的 `AgentEventPort`（结构匹配），
 * 所以那两处不必依赖 SseHub 的具体实现。
 */
export class SseHub {
  private readonly clients = new Set<SseClient>();

  add(client: SseClient): () => void {
    this.clients.add(client);
    return () => {
      this.clients.delete(client);
    };
  }

  publish(type: string, data: Record<string, unknown>, opts: { adminOnly?: boolean } = {}): void {
    if (this.clients.size === 0) return;
    const event: SseEvent = { type, at: new Date().toISOString(), data };
    for (const client of [...this.clients]) {
      if (opts.adminOnly && client.role !== 'admin') continue;
      try {
        client.send(event);
      } catch {
        // 写不进去（连接已断 / 缓冲满）就把这个客户端剔掉，否则每发一条都要抛一次
        this.clients.delete(client);
      }
    }
  }

  /** 当前在线连接数，给健康报告与测试用。 */
  size(): number {
    return this.clients.size;
  }
}
