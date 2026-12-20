import chokidar, { type FSWatcher } from 'chokidar';
import type { PluginRootLocation } from '@meow-house/sdk';
import type { AgentEventPort } from '../agents/runner.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { Scheduler } from '../agents/scheduler.js';
import type { ActionLibrary } from '../agents/actions.js';
import type { ConfigStore } from '../config/configStore.js';
import type { Indexer } from '../data/indexer.js';
import type { EventLog } from '../logs/logger.js';
import type { HousePaths } from '../paths.js';
import type { PanelRegistry } from '../plugins/panels.js';
import type { DelivererRegistry } from '../plugins/deliverers.js';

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
      /**
       * 插件扫描根（内置 + 外挂）。P9 起要**每个根都监听**：
       * 只盯一个根的话，往卷上装一只猫要重启才看得见，
       * 而内置那份改了却又要重载——两半的行为不一致最容易被当成「偶发」。
       */
      roots: PluginRootLocation[];
      config: ConfigStore;
      library: ActionLibrary;
      registry: AgentRegistry;
      /** 面板插件：和动作/猫住同一个根，一次重载一起刷新 */
      panels?: PanelRegistry;
      /** 投递器插件：同上，改了清单/入口要能立刻生效 */
      deliverers?: DelivererRegistry;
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
    // 每个插件根一个 watcher。动作与猫平铺在同一个目录里，所以一次重载会把库和名册
    // 都刷新（`doReloadActions` 内部已经带上了名册），不必再按 agentsDir 单独挂一条。
    for (const root of this.opts.roots) {
      this.watch(`actions:${root.kind}`, root.dir, () => this.reloadActions());
    }
  }

  private watch(kind: string, dir: string, run: () => Promise<void>): void {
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
    // 监听器出错（ENOSPC / 权限等）不能变成未捕获异常把整个进程带走：降级为告警。
    watcher.on('error', (error) => {
      const message = error instanceof Error ? error.message : String(error);
      this.opts.logs?.record('system.watch', { kind, error: message }, { level: 'warn' });
      this.opts.logger.error({ err: error, kind }, 'file watcher error');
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
    // 面板与动作平铺在同一个根：一次保存也要让面板表跟上，
    // 否则刚装好的面板要重启才出现在书架里。
    await this.opts.panels?.load();
    const panelErrors = this.opts.panels?.errorList() ?? [];
    if (panelErrors.length > 0) {
      this.opts.hub.publish('panels.error', { errors: panelErrors }, { adminOnly: true });
    }
    // 投递器同理：装好一个渠道插件不该要求重启内核
    await this.opts.deliverers?.load();
    const delivererErrors = this.opts.deliverers?.errorList() ?? [];
    if (delivererErrors.length > 0) {
      this.opts.hub.publish('deliverers.error', { errors: delivererErrors }, { adminOnly: true });
    }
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
