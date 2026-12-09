import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ActionLibrary } from './agents/actions.js';
import { CopyService } from './agents/copy.js';
import { AgentRegistry } from './agents/registry.js';
import { AgentRunner, type ActionExecutor } from './agents/runner.js';
import { RunContextStore } from './agents/runContext.js';
import { Scheduler } from './agents/scheduler.js';
import { AgentStateStore } from './agents/state.js';
import { AiService } from './ai/aiService.js';
import { AiUsageLedger } from './ai/usage.js';
import { buildApp, type BuildAppOptions } from './app.js';
import { SessionStore, sessionFilePath } from './auth/sessions.js';
import { ChangeService } from './changes/service.js';
import { ConfigStore } from './config/configStore.js';
import { DataService } from './data/dataService.js';
import { DedupeIndex } from './data/dedupe.js';
import { Indexer } from './data/indexer.js';
import { deliveryCron } from './delivery/cron.js';
import { OutboxService } from './delivery/outbox.js';
import { EventBus } from './events/bus.js';
import { HealthReporter } from './health/reporter.js';
import { EventLog } from './logs/logger.js';
import { LogStore } from './logs/store.js';
import { resolveHousePaths, type HousePaths } from './paths.js';
import { registerActionRoutes } from './routes/actions.js';
import { registerAgentRoutes } from './routes/agents.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerChangeRoutes } from './routes/changes.js';
import { registerConfigRoutes } from './routes/config.js';
import { registerDataRoutes } from './routes/data.js';
import { registerDelivererRoutes } from './routes/deliverers.js';
import { registerHomeRoutes } from './routes/home.js';
import { registerInternalRoutes } from './routes/internal.js';
import { registerInvestRoutes } from './routes/invest.js';
import { registerLogRoutes } from './routes/logs.js';
import { registerStreamRoute } from './routes/stream.js';
import { registerSubscriptionRoutes } from './routes/subscriptions.js';
import { registerUserRoutes } from './routes/users.js';
import { ReloadCoordinator } from './runtime/reload.js';
import { SseHub } from './sse/hub.js';

export interface HouseOptions {
  /** 不传就按 MEOW_ROOT / cwd 解析 */
  paths?: HousePaths;
  /** MEOW_SECRET：`*_enc` 密文的解密钥匙，只在内存里 */
  secret: string;
  /** 猫与动作的定义目录。默认 `<root>/agents` 与 `<root>/actions`（老仓布局）。 */
  agentsDir?: string;
  actionsDir?: string;
  /**
   * 动作执行器。**不传时每个动作都会判失败**（「没有可执行的脚本」），
   * 这是有意的：装配只能证明「管线通了」，具体一步干什么必须由执行器说明白。
   */
  executor?: ActionExecutor;
  logger?: boolean;
}

/** 装配产物：所有模块都建好、路由都挂上，但**还没 listen、也还没起调度**。 */
export interface House {
  app: FastifyInstance;
  paths: HousePaths;
  agentsDir: string;
  actionsDir: string;
  config: ConfigStore;
  data: DataService;
  dedupe: DedupeIndex;
  indexer: Indexer;
  library: ActionLibrary;
  copy: CopyService;
  registry: AgentRegistry;
  state: AgentStateStore;
  runner: AgentRunner;
  scheduler: Scheduler;
  hub: SseHub;
  events: EventBus;
  sessions: SessionStore;
  runCtx: RunContextStore;
  outbox: OutboxService;
  changes: ChangeService;
  reload: ReloadCoordinator;
  logStore: LogStore;
  logs: EventLog;
  ai: AiService;
  health: HealthReporter;
}

/**
 * 把整个房子装起来。
 *
 * 顺序是有依赖的，别随手调整：
 * 1. 配置先加载——动作库与名册都要问它「这个频道/源/provider 存不存在」；
 * 2. 名册再加载——调度器按名册注册班次，状态表按名册建初值；
 * 3. 路由最后挂——它们全都引用前面的实例。
 *
 * 这里**不起调度、不 listen**：谁调 `createHouse` 谁决定什么时候开始跑班次。
 * 老仓的启动入口必须等 listen 之后才起调度（子进程要打本机接口），新仓进程内执行
 * 没这个约束了，但顺序仍留在 `main.ts` 里显式表达，别埋进装配里。
 */
export async function createHouse(options: HouseOptions): Promise<House> {
  const paths = options.paths ?? resolveHousePaths();
  const agentsDir = options.agentsDir ?? path.join(paths.root, 'agents');
  const actionsDir = options.actionsDir ?? path.join(paths.root, 'actions');

  const config = new ConfigStore({ paths, secret: options.secret });
  await config.loadAll();

  const dedupe = new DedupeIndex(path.join(paths.data, 'index', 'dedupe.md'));
  await dedupe.load();
  const data = new DataService({ paths, dedupe });

  const sessions = new SessionStore(sessionFilePath(paths));
  await sessions.load();

  const library = new ActionLibrary({
    actionsDir,
    agentsDir,
    channelExists: (id) => Boolean(config.getChannel(id)),
    sourceExists: (id) => config.getSourcesRaw().some((source) => source.id === id),
    providerExists: (id) => config.getProvidersRaw().some((provider) => provider.id === id),
  });
  await library.load();
  const copy = new CopyService({ actionsDir, agentsDir });

  const registry = new AgentRegistry({ agentsDir, library });
  await registry.load();

  const state = new AgentStateStore();
  state.ensure(registry.list().map((agent) => agent.id));

  const hub = new SseHub();
  const events = new EventBus();
  const runCtx = new RunContextStore();
  const logStore = new LogStore({ paths });
  const appOptions: BuildAppOptions = {
    root: paths.root,
    logger: options.logger ?? true,
  };

  // 日志写失败要能从进程日志里看见，否则「日志不写」这件事本身没人知道
  const logs = new EventLog(logStore, (message) => console.error('log write failed:', message));
  const ai = new AiService({ config, usage: new AiUsageLedger({ paths }), logs });

  const runner = new AgentRunner({
    paths,
    state,
    events,
    logs,
    hub,
    runCtx,
    // 没有执行器也给一个「什么都不会」的：运行会明确报「没有可执行的脚本」，
    // 而不是静默成功写一条空记录
    executor: options.executor ?? { resolve: () => null },
  });

  const indexer = new Indexer({ paths, dedupe, channels: config.getChannels() });

  const scheduler = new Scheduler({
    registry,
    runner,
    hub,
    dataDir: paths.data,
    events,
    logs,
    logStore,
    // 邮差没有固定 cron，只有两个由配置驱动的调度点：日报与周报。
    // 面板改完 reload 即重建；漏跑交给 watchdog 补同一封，不会凭空多出一封。
    dynamicCron: () => deliveryCron(config.getDailyDelivery(), config.getWeeklyDelivery()),
  });

  const outbox = new OutboxService({ paths, logs });
  const health = new HealthReporter({ config, outbox, logStore, logs });

  const reload = new ReloadCoordinator({
    paths,
    agentsDir,
    actionsDir,
    config,
    library,
    registry,
    indexer,
    scheduler,
    hub,
    logs,
    logger: {
      info: (obj, message) => console.info(message ?? '', obj),
      error: (obj, message) => console.error(message ?? '', obj),
    },
  });

  const changes = new ChangeService({
    paths,
    agentsDir,
    actionsDir,
    registry,
    library,
    reload,
    hub,
    logs,
  });

  const app = await buildApp({
    ...appOptions,
    config,
    logStore,
    runner,
    sessions,
  });

  registerAuthRoutes(app, { config, sessions });
  registerUserRoutes(app, {
    config,
    onUsersChanged: () => {
      void reload.reloadConfig();
    },
  });
  registerConfigRoutes(app, { config, reload });
  registerSubscriptionRoutes(app, { config, outbox });
  registerDelivererRoutes(app, { config });
  registerActionRoutes(app, { actionsDir, library, registry, reload });
  registerAgentRoutes(app, {
    paths,
    agentsDir,
    library,
    copy,
    reload,
    registry,
    runner,
    scheduler,
    state,
  });
  registerDataRoutes(app, { data });
  registerHomeRoutes(app, { config, outbox, registry, logStore });
  registerInvestRoutes(app, { paths });
  registerStreamRoute(app, { hub, registry, state });
  registerChangeRoutes(app, { changes });
  registerLogRoutes(app, { logStore });
  registerInternalRoutes(app, {
    paths,
    agentsDir,
    actionsDir,
    runCtx,
    state,
    hub,
    data,
    ai,
    config,
    outbox,
    registry,
    runner,
    scheduler,
    changes,
    library,
    logStore,
    logs,
  });

  return {
    app,
    paths,
    agentsDir,
    actionsDir,
    config,
    data,
    dedupe,
    indexer,
    library,
    copy,
    registry,
    state,
    runner,
    scheduler,
    hub,
    events,
    sessions,
    runCtx,
    outbox,
    changes,
    reload,
    logStore,
    logs,
    ai,
    health,
  };
}
