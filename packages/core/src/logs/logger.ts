import type { LogLevel, LogStore } from './store.js';

export interface RecordOptions {
  level?: LogLevel;
  agent?: string;
  runId?: string;
}

/**
 * 业务代码只依赖这个薄封装：不抛错、不阻塞，写失败只通过 onError 暴露。
 *
 * 为什么不让调用方直接 await store.append()：日志是旁路，它失败不该让一只猫的班次
 * 失败。但要能看见它失败——onError 通常接到控制台，排障时至少不静默。
 */
export class EventLog {
  constructor(
    private readonly store: LogStore,
    private readonly onError?: (message: string) => void,
  ) {}

  record(type: string, data: Record<string, unknown> = {}, opts: RecordOptions = {}): void {
    const entry = {
      ts: new Date().toISOString(),
      type,
      level: opts.level ?? 'info',
      data,
      ...(opts.agent ? { agent: opts.agent } : {}),
      ...(opts.runId ? { run_id: opts.runId } : {}),
    };
    void this.store.append(entry).catch((error) => {
      this.onError?.(error instanceof Error ? error.message : String(error));
    });
  }
}
