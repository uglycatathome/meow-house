import chokidar, { type FSWatcher } from 'chokidar';
import path from 'node:path';
import type { AgentEventPort } from '../agents/runner.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { Scheduler } from '../agents/scheduler.js';
import type { ActionLibrary } from '../agents/actions.js';
import type { ConfigStore } from '../config/configStore.js';
import type { Indexer } from '../data/indexer.js';
import type { EventLog } from '../logs/logger.js';
import type { HousePaths } from '../paths.js';

export interface ReloadStatus {
  at: string | null;
  ok: boolean;
  kind: 'config' | 'actions' | 'agents' | null;
  errors: string[];
}

/**
 * chokidar 校验 `ignored` 前会把路径统一成 `/` 分隔，这里同样归一化。
 * 否则 Windows 下 `memory/`、`runs/` 会漏判：运行记录写盘反过来触发重载，
 * 重载又跑一次、再写一批记录 —— 无限重载风暴。
 */
export function isIgnoredPath(file: string): boolean {
  const normalized = file.replace(/\\/g, '/');
  return (
    ['/.build/', '/runs/', '/memory/'].some((segment) => normalized.includes(segment)) ||
    /(\/\.build|\/runs|\/memory)$/.test(normalized)
  );
}

/**
 * 热重载：config / actions / agents 三个目录各一个 watcher，300ms 去抖。
 *
 * 所有重载**串行**（`queue`）：配置重载会重建动态 cron，动作重载会重建名册，
 * 两边并发就会让调度器看到半张名册。
 */
export class ReloadCoordinator {
  private watchers: FSWatcher[] = [];
  private current: ReloadStatus = { at: null, ok: true, kind: null, errors: [] };
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly opts: {
      paths: HousePaths;
      agentsDir: string;
      actionsDir: string;
      config: ConfigStore;
      library: ActionLibrary;
      registry: AgentRegistry;
      indexer: Indexer;
      scheduler: Scheduler;
      hub: AgentEventPort;
      logs?: EventLog;
      logger: { info: (o: unknown, m?: string) => void; error: (o: unknown, m?: string) => void };
    },
  ) {}

  status(): ReloadStatus {
    return this.current;
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  start(): void {
    this.watch('config', this.opts.paths.config, () => this.reloadConfig());
    this.watch('actions', this.opts.actionsDir, () => this.reloadActions());
    // P2 起动作与猫平铺在同一个插件目录：此时再挂一个 watcher 会让每次保存
    // 触发两条重载（动作先重载库、再重载名册；猫这条只重载名册），既重复又可能
    // 让名册读到还没重载的旧库。只留动作那条，它内部已经把名册一起重载了。
    const sameDir = path.resolve(this.opts.actionsDir) === path.resolve(this.opts.agentsDir);
    if (!sameDir) this.watch('agents', this.opts.agentsDir, () => this.reloadAgents());
  }

  private watch(kind: 'config' | 'actions' | 'agents', dir: string, run: () => Promise<void>): void {
    const watcher = chokidar.watch(dir, {
      ignoreInitial: true,
      depth: 3,
      ignored: (file: string) => isIgnoredPath(file),
    });
    watcher.on('all', () => {
      const existing = this.timers.get(kind);
      if (existing) clearTimeout(existing);
      // 编辑器保存一次会连发好几个事件（rename + add），300ms 内合并成一次重载
      this.timers.set(
        kind,
        setTimeout(() => {
          this.timers.delete(kind);
          void run();
        }, 300),
      );
    });
    this.watchers.push(watcher);
  }

  reloadConfig(): Promise<void> {
    return this.enqueue(() => this.doReloadConfig());
  }

  private async doReloadConfig(): Promise<void> {
    const started = Date.now();
    try {
      await this.opts.config.loadAll();
      this.opts.indexer.setChannels(this.opts.config.getChannels());
      // 周报送达时刻写在 site.md 里，重载后必须重建动态 cron，否则面板改了不生效
      this.opts.scheduler.reloadDynamicCron();
      this.current = { at: new Date().toISOString(), ok: true, kind: 'config', errors: [] };
      this.opts.logs?.record('system.reload', { kind: 'config', ok: true, duration_ms: Date.now() - started, errors: [] });
      this.opts.hub.publish('config.changed', {});
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.current = { at: new Date().toISOString(), ok: false, kind: 'config', errors: [message] };
      this.opts.logs?.record(
        'system.reload',
        { kind: 'config', ok: false, duration_ms: Date.now() - started, errors: [message] },
        { level: 'error' },
      );
      this.opts.hub.publish('config.error', { errors: [message] }, { adminOnly: true });
      this.opts.logger.error({ err: error }, 'config reload failed');
    }
  }

  reloadActions(): Promise<void> {
    return this.enqueue(() => this.doReloadActions());
  }

  private async doReloadActions(): Promise<void> {
    await this.opts.library.load();
    await this.doReloadAgents();
    const errors = this.opts.library.errorsList();
    if (errors.length > 0) {
      this.opts.hub.publish('actions.error', { errors }, { adminOnly: true });
    }
  }

  reloadAgents(): Promise<void> {
    return this.enqueue(() => this.doReloadAgents());
  }

  private async doReloadAgents(): Promise<void> {
    const started = Date.now();
    await this.opts.registry.load();
    this.opts.indexer.setChannels(this.opts.config.getChannels());
    await this.opts.scheduler.reload();
    const errors = this.opts.registry.errorList();
    const messages = errors.map((e) => `${e.id}: ${e.error}`);
    this.current = {
      at: new Date().toISOString(),
      ok: errors.length === 0,
      kind: 'agents',
      errors: messages,
    };
    this.opts.logs?.record(
      'system.reload',
      { kind: 'agents', ok: errors.length === 0, duration_ms: Date.now() - started, errors: messages.slice(0, 10) },
      { level: errors.length === 0 ? 'info' : 'warn' },
    );
    if (errors.length > 0) {
      this.opts.hub.publish('agents.error', { errors }, { adminOnly: true });
    }
    this.opts.hub.publish('agents.changed', {});
  }

  async close(): Promise<void> {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.all(this.watchers.map((watcher) => watcher.close()));
    this.watchers = [];
  }
}
