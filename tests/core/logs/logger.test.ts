import { describe, expect, it } from 'vitest';
import { EventLog } from '../../../packages/core/src/logs/logger.ts';
import type { LogEntry, LogStore } from '../../../packages/core/src/logs/store.ts';

describe('EventLog', () => {
  it('写入默认等级并透传猫与运行 id', async () => {
    const seen: LogEntry[] = [];
    const store = {
      append: async (entry: LogEntry) => {
        seen.push(entry);
      },
    } as unknown as LogStore;
    const logs = new EventLog(store);
    logs.record('run.started', { trigger: 'cron' }, { agent: 'tabby', runId: 'r1' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen[0]).toMatchObject({ type: 'run.started', level: 'info', agent: 'tabby', run_id: 'r1' });
    expect(seen[0]!.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('存储失败不抛出异常，只通过 onError 暴露', async () => {
    const store = {
      append: async () => {
        throw new Error('disk full');
      },
    } as unknown as LogStore;
    const errors: string[] = [];
    const logs = new EventLog(store, (message) => errors.push(message));
    expect(() => logs.record('run.finished', {})).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errors).toEqual(['disk full']);
  });

  it('显式等级被保留（warn/error 决定要不要叫人）', async () => {
    const seen: LogEntry[] = [];
    const store = {
      append: async (entry: LogEntry) => {
        seen.push(entry);
      },
    } as unknown as LogStore;
    const logs = new EventLog(store);
    logs.record('delivery.finished', { status: 'failed' }, { level: 'error' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen[0]!.level).toBe('error');
  });
});
