#!/usr/bin/env tsx
/**
 * `plugins.lock.json` 的生成与校验。
 *
 * lock 只做一件事：证明「发出去的那份产物没被改过」。所以：
 * - 生成：扫 `plugins/builtin`，为每个插件记 id / kind / version / entry / sha256。
 * - 校验（CI / 发版前）：与磁盘逐项比对；**缺插件、产物被改、冒出未登记插件都算失败**。
 *
 * 运行期（`main.ts`）用的是同一个 `verifyLock()`，但处置不同：缺插件只报错继续
 * （用户卸载是合法动作），产物不一致则拒绝启动（被改过的东西不该带着跑）。
 *
 * 用法：
 *   npx tsx scripts/plugin-lock.ts          # 重新生成
 *   npx tsx scripts/plugin-lock.ts --check  # 校验，任何差异都非零退出
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanPlugins, verifyLock, writeLock } from '../packages/core/src/plugins/lock.ts';
import { PLUGINS_DIR } from './plugin-manifests.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const LOCK_PATH = path.join(repoRoot, 'plugins.lock.json');

/**
 * 部署时插件在卷上（`MEOW_PLUGINS_DIR` / `MEOW_LOCK_FILE`），这里必须能跟着走——
 * 否则运维改了卷上的插件就无法重算指纹，下次重启必然被「与 lock 不一致」拦下。
 *
 * **`--check` 永远只看仓库里那一份**：门禁不能因为跑它的机器设了环境变量就换目标，
 * 那种门禁等于没有。
 */
function targets(check: boolean): { pluginsDir: string; lockFile: string } {
  const envPlugins = process.env.MEOW_PLUGINS_DIR;
  const envLock = process.env.MEOW_LOCK_FILE;
  // 一条环境变量都没设 = 仓库内动作，用默认位置（`plugins/builtin` + 房根的 lock）
  if (check || (!envPlugins && !envLock)) return { pluginsDir: PLUGINS_DIR, lockFile: LOCK_PATH };
  const pluginsDir = envPlugins ? path.resolve(envPlugins) : PLUGINS_DIR;
  const lockFile = envLock ? path.resolve(envLock) : path.join(path.dirname(pluginsDir), 'plugins.lock.json');
  return { pluginsDir, lockFile };
}

async function main(): Promise<void> {
  const check = process.argv.includes('--check');
  const { pluginsDir, lockFile } = targets(check);

  if (!check) {
    const lock = await writeLock(pluginsDir, lockFile);
    console.log(`已写入 ${lockFile}：${lock.plugins.length} 个插件（apiVersion ${lock.apiVersion}）`);
    for (const plugin of lock.plugins) {
      console.log(`  ${plugin.id}  ${plugin.kind}  ${plugin.version}  ${plugin.hash.slice(0, 15)}…`);
    }
    return;
  }

  const result = await verifyLock(pluginsDir, lockFile);
  if (!result) {
    console.error(`没有 ${path.basename(lockFile)}（跑 npm run lock 生成）`);
    process.exit(1);
  }
  const issues = [
    ...result.problems.map((line) => `不一致：${line}`),
    ...result.missing.map((line) => `缺失：${line}`),
  ];
  if (issues.length > 0) {
    console.error(`${path.basename(lockFile)} 与 ${pluginsDir} 不匹配：`);
    for (const line of issues) console.error(`  - ${line}`);
    process.exit(1);
  }

  // 校验通过也把数量打出来：CI 日志里能看到到底锁了多少个插件，而不是只有一句「通过」
  const { plugins } = await scanPlugins(pluginsDir);
  console.log(`${path.basename(lockFile)} 校验通过：${plugins.length} 个插件与 lock 一致`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
