import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { PluginRootLocation } from '@meow-house/sdk';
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
import { PluginDeliveryRunner } from './delivery/pluginDeliverer.js';
import { EventBus } from './events/bus.js';
import { HealthReporter } from './health/reporter.js';
import { EventLog } from './logs/logger.js';
import { LogStore } from './logs/store.js';
import { resolveHousePaths, resolveRoots, type HousePaths } from './paths.js';
import { findCrossRootDuplicates } from './plugins/manifests.js';
import { DelivererRegistry } from './plugins/deliverers.js';
import { PanelRegistry } from './plugins/panels.js';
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
import { registerPanelRoutes } from './routes/panels.js';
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
   * **外挂**插件根（卷上那批第三方插件）。不传就按 `MEOW_PLUGINS_DIR` 解析；
   * 内置根永远是 `<root>/plugins/builtin`，见 `resolvePluginRoots`。
   */
  pluginsDir?: string;
  /**
   * 只用一个扫描根时的写法（测试常用）：给了就不再读内置/外挂两根。
   * 两个都给了就两个都扫（平铺目录，靠清单的 kind 区分）。
   */
  agentsDir?: string;
  actionsDir?: string;
  /**
   * 是否要求每个插件目录都有 `plugin.json`。
   * 默认：用默认插件目录时为 true（内置与第三方都必须有清单）；显式传了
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
  /** 实际扫的插件根（内置在前、外挂在后；单根时只有一个） */
  roots: PluginRootLocation[];
  /**
   * 可以写的那一个根：面板新建动作/猫、`meow plugin add`、doctor 的自动修复都写这里。
   * 有外挂就用外挂（内置在镜像里通常只读），没有就退回内置。
   */
  writableDir: string;
  config: ConfigStore;
  data: DataService;
  dedupe: DedupeIndex;
  indexer: Indexer;
  library: ActionLibrary;
  copy: CopyService;
  registry: AgentRegistry;
  /** 面板插件（`kind: 'panel'`）：静态页由宿主按版本号托管，不执行插件代码 */
  panels: PanelRegistry;
  /** 投递器插件（`kind: 'deliverer'`）：清单 + 入口 + 权限，按渠道 id 被 sender 调用 */
  delivererPlugins: DelivererRegistry;
  /** 插件渠道的运行时；测试注入假执行器时不存在 */
  pluginDeliverer?: PluginDeliveryRunner;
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
  // 唯一解析口：内置根永远是 <root>/plugins/builtin；外挂根来自 MEOW_PLUGINS_DIR
  // （或调用方显式给的 pluginsDir）。
  const locations = resolveRoots(paths, options.pluginsDir ? { pluginsDir: options.pluginsDir } : {});
  const explicit = [...new Set([options.agentsDir, options.actionsDir].filter((dir): dir is string => Boolean(dir)))];
  const usingDefaultDirs = explicit.length === 0;
  const roots: PluginRootLocation[] = usingDefaultDirs
    ? (locations.external ? [locations.builtin, locations.external] : [locations.builtin])
    : explicit.map((dir) => ({ kind: 'external' as const, dir, lockFile: path.join(dir, 'plugins.lock.json') }));
  const pluginDirs = roots.map((root) => root.dir);

  /**
   * 两个加载器各自扫哪些目录。
   *
   * 默认（生产/本地）两条都等于插件根（平铺，靠清单的 kind 区分）。
   * 显式给 `agentsDir` / `actionsDir` 时**保持老语义**：猫只在 agentsDir、
   * 动作只在 actionsDir——那是测试夹具的形态（两边各放一种），把两个目录合并成
   * 「两个根」会立刻撞出「同 id 重复」（同一只猫的定义在 agents 里、动作在 actions 里
   * 并不冲突），也会把 `agents/<id>/actions/<a>` 的私有副本当成共享动作加载。
   */
  const agentDirs = usingDefaultDirs ? pluginDirs : [options.agentsDir ?? explicit[0]!];
  const actionDirs = usingDefaultDirs ? pluginDirs : [options.actionsDir ?? explicit[0]!];

  // 能写的那一个根：有外挂就写外挂（内置在镜像里通常只读），否则退回内置/唯一那个根
  const writableDir = locations.external?.dir ?? pluginDirs[pluginDirs.length - 1]!;
  const requireManifest = options.requireManifest ?? usingDefaultDirs;

  // 跨根同 id 必须在装载前拦掉：让第三方包悄悄顶掉内置猫是最难查的一类意外。
  // 只在「真的有两个根」时查——显式给的 agentsDir/actionsDir 是分工，不是两个根。
  const duplicates =
    usingDefaultDirs && locations.external ? await findCrossRootDuplicates(pluginDirs) : [];
  if (duplicates.length > 0) {
    const detail = duplicates
      .map((item) => `  - ${item.id}：${item.paths.join(' 与 ')}`)
      .join('\n');
    throw new Error(
      `插件 id 在两个扫描根里重复，拒绝装载：\n${detail}\n` +
        '内置插件留在镜像里、卷上只放第三方插件；要覆盖同名插件请改 id 或加 @scope 前缀。',
    );
  }

  const config = new ConfigStore({ paths, secret: options.secret });
  await config.loadAll();

  const dedupe = new DedupeIndex(path.join(paths.data, 'index', 'dedupe.md'));
  await dedupe.load();
  // scheduler 在 data 之后才构造：先挂转发函数，构造完再把「写盘通知」接上去。
  let notifyDataWritten: ((file: string) => void) | null = null;
  const data = new DataService({ paths, dedupe, onWrite: (file) => notifyDataWritten?.(file) });

  const sessions = new SessionStore(sessionFilePath(paths));
  await sessions.load();

  const library = new ActionLibrary({
    dirs: actionDirs,
    channelExists: (id) => Boolean(config.getChannel(id)),
    sourceExists: (id) => config.getSourcesRaw().some((source) => source.id === id),
    providerExists: (id) => config.getProvidersRaw().some((provider) => provider.id === id),
    requireManifest,
  });
  await library.load();

  const registry = new AgentRegistry({ dirs: agentDirs, library, requireManifest });
  await registry.load();

  // 面板与猫/动作同住在插件根里（平铺），只是消费方式不同：不打包、不起进程。
  const panels = new PanelRegistry({ dirs: pluginDirs });
  await panels.load();

  // 投递器插件也是平铺的：它们要被真正执行，所以单独一张表（入口、权限、target 约定）
  const delivererPlugins = new DelivererRegistry({ dirs: pluginDirs });
  await delivererPlugins.load();

  // 私有副本的源与目标都问扫描结果要（P9 起插件可能来自两个根）
  const copy = new CopyService({
    actionDir: (id) => library.dirOf(id),
    agentDir: (id) => registry.dirOf(id),
  });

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

  // 插件渠道的运行时：起子进程这件事由动作执行器负责，本模块只管身份/配额/失败语义。
  // 测试注入假执行器时不建它——那时插件渠道会得到一条明确的「运行时没接上」。
  const pluginDeliverer = scriptExecutor
    ? new PluginDeliveryRunner({ registry: delivererPlugins, executor: scriptExecutor, runCtx })
    : undefined;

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
  // 频道事件不再靠监听 data/channels（历史文件会把 inotify watch 用尽），改由写盘后通知。
  notifyDataWritten = (file) => scheduler.notifyDataFile(file);

  const outbox = new OutboxService({ paths, logs });
  const health = new HealthReporter({ config, outbox, logStore, logs });

  const reload = new ReloadCoordinator({
    paths,
    roots,
    config,
    library,
    registry,
    panels,
    deliverers: delivererPlugins,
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
    agentDir: (id) => registry.dirOf(id),
    actionDir: (id) => library.dirOf(id),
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
  registerSubscriptionRoutes(app, {
    config,
    outbox,
    deliverers: delivererPlugins,
  });
  registerDelivererRoutes(app, {
    config,
    deliverers: delivererPlugins,
    ...(pluginDeliverer ? { pluginDeliverer } : {}),
  });
  registerPanelRoutes(app, { panels });
  registerActionRoutes(app, {
    actionDir: (id) => library.dirOf(id),
    writableDir,
    library,
    registry,
    reload,
  });
  registerAgentRoutes(app, {
    paths,
    agentDir: (id) => registry.dirOf(id),
    writableDir,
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
    agentDir: (id) => registry.dirOf(id),
    actionDir: (id) => library.dirOf(id),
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
    ...(pluginDeliverer ? { pluginDeliverer } : {}),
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
    roots,
    writableDir,
    config,
    data,
    dedupe,
    indexer,
    library,
    copy,
    registry,
    panels,
    delivererPlugins,
    ...(pluginDeliverer ? { pluginDeliverer } : {}),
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
