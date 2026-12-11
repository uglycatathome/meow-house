import { ensureBootstrapAdmin } from './auth/bootstrap.js';
import { runHousekeeping } from './data/housekeeping.js';
import { DELIVERY_AGENT } from './delivery/cron.js';
import { startDeliveryWatchdog } from './delivery/watchdog.js';
import { createHouse } from './house.js';
import { verifyLock } from './plugins/lock.js';
import { resolveHousePaths, resolveRoots } from './paths.js';
import path from 'node:path';

/**
 * 启动入口。
 *
 * 动作跑在**独立子进程**里（P4），但它们只通过 IPC 回内核，不经过端口——
 * 所以调度理论上不必等 listen 就能起。这里仍然先 listen 再起调度，
 * 让「服务可用」与「开始跑班次」的先后关系保持可读（也便于部署脚本判断重启时机）。
 */

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? '127.0.0.1';
const SECRET = process.env.MEOW_SECRET;

if (!SECRET) {
  console.error('缺少环境变量 MEOW_SECRET，请参考 .env.example 配置后重试');
  process.exit(1);
}

// 本地开发默认绑回环，避免误暴露到局域网（线上由 Caddy 反代）
const paths = resolveHousePaths();
/**
 * 插件扫描根：**内置（镜像）+ 外挂（卷）**，见 `resolvePluginRoots`。
 * 校验与加载必须读同一个解析结果——两边各自拼路径，迟早出现
 * 「校验的是镜像里那份、跑的是卷上那份」，被改过的插件就这么上岗了。
 */
const roots = resolveRoots(paths);
const rootList = roots.external ? [roots.builtin, roots.external] : [roots.builtin];

/**
 * 逐根核对指纹。三类结果处置不同，别合并：
 * - **产物被改 / 冒出未登记插件** → 拒绝启动。带着被改过的内核跑，比不跑更危险。
 * - **插件目录被删** → 记 error 继续启动。卸载是用户的合法动作；真正会影响谁，
 *   由名册在加载时逐只猫报「引用的 action 不存在」，这里只负责把事实喊出来。
 * - **外挂根没配 lock**（卷上第一次装之前）→ 只提示一句：那不代表产物被改过。
 */
for (const root of rootList) {
  const lock = await verifyLock(root.dir, root.lockFile);
  const label = root.kind === 'builtin' ? '内置' : '外挂';
  if (lock && lock.problems.length > 0) {
    console.error(`${label}插件与 ${path.basename(root.lockFile)} 不一致（目录：${root.dir}），拒绝启动：`);
    for (const line of lock.problems) console.error(`  - ${line}`);
    console.error(
      root.kind === 'builtin'
        ? '如果确实改过内置插件，跑 `npm run lock` 重新生成并在评审里说明原因。'
        : '外挂插件请用 `meow plugin add` 重装（它会重算卷上的 lock）。',
    );
    process.exit(1);
  }
  if (lock && lock.missing.length > 0) {
    console.error(`以下插件不在 ${root.dir} 里（被卸载或没检出），相关猫会在名册里报错：`);
    for (const line of lock.missing) console.error(`  - ${line}`);
  }
}

const house = await createHouse({ secret: SECRET, paths });

const bootstrap = await ensureBootstrapAdmin({ store: house.config, paths: house.paths });
if (bootstrap.created) {
  console.log('========================================');
  console.log(`已创建管理员账号 owner，一次性密码: ${bootstrap.password}`);
  console.log('请登录后立即修改密码');
  console.log('========================================');
}

house.reload.start();
await runHousekeeping({ paths: house.paths, indexer: house.indexer });
await house.logStore.cleanup();
await house.logStore.ensureRecentSummaries(2);

/**
 * 启动能走到这里，说明配置已经加载成功——补一条 reload 成功事件，让「最后一条重载」自然翻绿。
 *
 * 没有它，「改配置写错 → 立刻改回来 → 重启」这条恢复路径在日志里是隐形的：
 * 启动只写 `system.startup`，重载状态仍停在昨天那次失败上，第二天必然误报
 * 「重载失败且未恢复（仍在跑旧配置）」。`kind: 'boot'` 供摘要区分：
 * 它不算一次人为重载（不参与「重载 N 次」计数），只用来判恢复。
 */
house.logs.record('system.reload', { kind: 'boot', ok: true, duration_ms: 0, errors: [] });
house.logs.record('system.startup', {
  // 插件可能在卷上：把「这次到底读了哪些目录」记下来，排障时不用猜
  plugins_dir: rootList.map((root) => `${root.kind}:${root.dir}`).join(' + '),
  agents: house.registry.list().length,
  actions: house.library.list().length,
  panels: house.panels.list().length,
  errors: [
    ...house.registry.errorList(),
    ...house.library.errorsList(),
    ...house.panels.errorList(),
  ].map((item) => `${item.id}: ${item.error}`),
});

/**
 * 健康提醒自己也是一封待发邮件：生成完立刻叫一次邮差。
 * 它的生成时刻跟着进程启动走（每 30 分钟一班、8 点后第一班），常见是 08:13——
 * 那时日报已经发完，队列里新添的这一封没有班次可搭，只靠 watchdog 要等超时 20 分钟才补发。
 */
let listening = false;
const runHealth = (): void => {
  void house.health
    .run()
    .then(async (result) => {
      // 只有真往队列里塞了新的一封才叫邮差：`health.exists`（当天已在队列/已发）虽然
      // 也返回 reported，但 recipients 是空的，再叫一次只是白跑一班。
      if (result.status !== 'reported' || result.recipients.length === 0 || !listening) return;
      await house.scheduler.enqueue(DELIVERY_AGENT, 'catchup');
    })
    .catch((error) => console.error('健康提醒生成失败', error));
};
runHealth();

// 送信兜底：整点漏跑时（VM 内存吃紧、容器刚重启）把到点没发的信补上，见 delivery/watchdog.ts。
// 用 catchup 而不是 manual：manual 会忽略计划时间，补跑会把还没到点的周报提前发出去。
const watchdog = startDeliveryWatchdog({
  outbox: house.outbox,
  nudge: () => house.scheduler.enqueue(DELIVERY_AGENT, 'catchup'),
  logs: house.logs,
});

setInterval(runHealth, 30 * 60 * 1000);

setInterval(async () => {
  await runHousekeeping({ paths: house.paths, indexer: house.indexer });
  await house.logStore.cleanup();
  await house.logStore.ensureRecentSummaries(2);
  await house.sessions.prune();
}, 24 * 3600 * 1000);

await house.app.listen({ port: PORT, host: HOST });
house.app.log.info(`meow-house 已启动: http://${HOST}:${PORT}`);
/** 从这里开始，健康提醒生成完叫邮差才是安全的（之前请求可能打不通自己）。 */
listening = true;

await house.scheduler.start();
void watchdog.runNow();

const shutdown = async (signal: string): Promise<void> => {
  house.app.log.info(`收到 ${signal}，开始关闭`);
  watchdog.stop();
  await house.scheduler.stop();
  await house.reload.close();
  await house.app.close();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
