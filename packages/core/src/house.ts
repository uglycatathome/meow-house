import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ActionLibrary } from './agents/actions.js';
import { CopyService } from './agents/copy.js';
import { AgentRegistry } from './agents/registry.js';
import { ScriptActionExecutor } from './agents/executor.js';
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
import { resolveHousePaths, resolvePluginsDir, type HousePaths } from './paths.js';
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
  /**
   * 插件目录（P2 起平铺：动作与猫住在同一个父目录，靠 `plugin.json` 的 kind 区分）。
   * 不传就按 `MEOW_PLUGINS_DIR` → `<root>/plugins/builtin` 解析（见 `resolvePluginsDir`）：
   * 部署时插件挂在卷上，本地开发仍在仓库里，两个消费者读同一个函数。
   */
  pluginsDir?: string;
  /** 单独特化时用；默认都等于 {@link pluginsDir} */
  agentsDir?: string;
  actionsDir?: string;
  /**
   * 是否要求每个插件目录都有 `plugin.json`。
   * 默认：用默认插件目录时为 true（内置插件必须有清单）；显式传了
   * `agentsDir`/`actionsDir`（多半是测试的临时目录）时为 false。
   */
  requireManifest?: boolean;
  /**
   * 动作执行器。不传时用 {@link ScriptActionExecutor}：**每一步一个独立子进程**，
   * 经 IPC + 真内部路由拿宿主能力。传了就用传进来的——测试里常传一个只做空转的
   * 假执行器，用来把「装配对不对」和「动作实现有没有」分开验。
   */
  executor?: ActionExecutor;
  logger?: boolean;
}

/** 装配产物：所有模块都建好、路由都挂上，但**还没 listen、也还没起调度**。 */
export interface House {
  app: FastifyInstance;
  paths: HousePaths;
  /** 插件根目录（平铺）。`agentsDir`/`actionsDir` 默认都指它 */
  pluginsDir: string;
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
 * 顺序仍留在 `main.ts` 里显式表达，别埋进装配里。
 */
export async function createHouse(options: HouseOptions): Promise<House> {
  const paths = options.paths ?? resolveHousePaths();
  // 唯一解析口：显式参数 > MEOW_PLUGINS_DIR（部署时挂卷） > <root>/plugins/builtin
  const pluginsDir = resolvePluginsDir(paths, options.pluginsDir);
  const usingDefaultDirs = options.agentsDir === undefined && options.actionsDir === undefined;
  const agentsDir = options.agentsDir ?? pluginsDir;
  const actionsDir = options.actionsDir ?? pluginsDir;
  const requireManifest = options.requireManifest ?? usingDefaultDirs;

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
    requireManifest,
  });
  await library.load();
  const copy = new CopyService({ actionsDir, agentsDir });

  const registry = new AgentRegistry({ agentsDir, library, requireManifest });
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

  // 默认执行器：真跑动作脚本，**每步一个子进程**。宿主（app）还没建好，
  // 装配末尾再 bindHost。传了 executor 就用传进来的（测试里的假执行器），不去动它的宿主。
  const scriptExecutor = options.executor
    ? null
    : new ScriptActionExecutor({
        cacheDir: path.join(paths.data, '.cache', 'actions'),
        // 子进程的 cwd = 房根：有插件靠「从 cwd 往上找 package.json」定位仓库根，
        // 让它们看到和内核一样的目录，别按内核被启动时所在的位置去猜
        cwd: paths.root,
      });

  const runner = new AgentRunner({
    paths,
    state,
    events,
    logs,
    hub,
    runCtx,
    // 没有执行器也给一个「什么都不会」的：运行会明确报「没有可执行的脚本」，
    // 而不是静默成功写一条空记录
    executor: options.executor ?? scriptExecutor!,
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

  // 动作脚本要调内部接口：此刻路由已挂完，把 inject 接到执行器的运行绑定上。
  // 走 inject 而不是真 HTTP，是为了让「权限」只有一份实现——动作和外部调用者
  // 过的是同一组路由、同一套 io 校验与 internal.denied 记录。
  // 子进程发来的是「我要调 /data」，票由这里贴：插件进程自己拿不到票。
  scriptExecutor?.bindHost({ call: (token, p, callOptions) => injectInternal(app, token, p, callOptions) });

  // 关屋要收尸：还活着的插件子进程一律杀掉，别留定时器在后台数内存
  app.addHook('onClose', async () => {
    scriptExecutor?.dispose();
    options.executor?.dispose?.();
  });

  return {
    app,
    paths,
    pluginsDir,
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

/**
 * 插件子进程 → 内部路由的宿主侧通道。
 *
 * 子进程把「我要调 /data」通过 IPC 发上来，这里用 `app.inject()` 替它发一次请求。
 * 为什么还是 inject 而不是真 HTTP：
 * - 不用先 listen（测试里 `createHouse()` 直接能跑动作）、不占端口、不经过 TCP 编解码；
 * - 走的仍是**完整请求生命周期**：`/api/internal` 的 token 钩子、io 校验、
 *   `internal.denied` / `internal.stale-token` 记录一条不少；
 *   动作里看到的失败信息也按「状态码 + 响应体」给，和老仓 HTTP 版一致
 *   （`ctx.outbox.get()` 正是靠 404 判断「没有这一封」）。
 * - **票贴在这一侧**：子进程只知道路径，不知道 token。
 */
async function injectInternal(
  app: FastifyInstance,
  token: string,
  internalPath: string,
  options: { method?: 'GET' | 'POST' | 'PUT'; body?: unknown } = {},
): Promise<unknown> {
  const method = options.method ?? 'GET';
  const response = await app.inject({
    method,
    url: `/api/internal${internalPath}`,
    headers: { authorization: `Bearer ${token}` },
    ...(options.body === undefined ? {} : { payload: options.body as Record<string, unknown> }),
  });
  if (response.statusCode >= 400) {
    throw new Error(`内部接口 ${internalPath} 失败: ${response.statusCode} ${response.body}`);
  }
  return response.body ? JSON.parse(response.body) : undefined;
}
