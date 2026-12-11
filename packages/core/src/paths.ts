import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * 房屋的目录约定。P0 只需要只读路径；P1 起 config/ 与 data/ 由 ConfigStore /
 * DataService 接管，这里仍是唯一的路径来源，避免各处自己拼 path.join。
 *
 * 注意：真实 config/ 与 data/ 永不进仓（.gitignore + scripts/boundary-check.mjs 双重拦截）。
 */
export interface HousePaths {
  /** 仓库根（默认 process.cwd()，可用 MEOW_ROOT 覆盖） */
  readonly root: string;
  /** 真实配置目录（不进仓） */
  readonly config: string;
  /** 真实运行数据目录（不进仓） */
  readonly data: string;
  /** 3D 门面静态资源 */
  readonly web: string;
  /** 控制台构建产物 */
  readonly admin: string;
  /** 已安装插件运行目录 */
  readonly runtime: string;
  /**
   * 内置插件目录。**部署时可以挂到卷上**（`MEOW_PLUGINS_DIR` 覆盖），
   * 这样改插件文案不用重建镜像——见 {@link resolvePluginsDir}。
   */
  readonly plugins: string;
}

export function resolveHousePaths(root?: string): HousePaths {
  const base = path.resolve(root ?? process.env.MEOW_ROOT ?? process.cwd());
  return {
    root: base,
    config: path.join(base, 'config'),
    data: path.join(base, 'data'),
    web: path.join(base, 'web'),
    admin: path.join(base, 'admin', 'dist'),
    runtime: path.join(base, 'runtime'),
    plugins: path.join(base, 'plugins', 'builtin'),
  };
}

/**
 * 插件目录的唯一解析口：**显式参数 > `MEOW_PLUGINS_DIR` > 房根下的默认位置**。
 *
 * 为什么要有这一层（P5）：内置插件从「镜像内容」变成「挂载卷里的东西」之后，
 * 容器里的目录是 `/plugins`，本地开发仍是 `<root>/plugins/builtin`。
 * 两个消费者必须读同一个值——`createHouse()`（加载）与 `main.ts` 的 `verifyLock()`
 * （启动前校验指纹）——否则会出现「校验的是镜像里那份、跑的是卷上那份」，
 * 被改过的插件悄悄上岗。
 *
 * 相对路径按房根解析：卷挂载点常写成 `./plugins` 这种形式。
 */
export function resolvePluginsDir(paths: HousePaths, override?: string): string {
  const raw = override ?? process.env.MEOW_PLUGINS_DIR;
  if (!raw) return paths.plugins;
  return path.isAbsolute(raw) ? raw : path.resolve(paths.root, raw);
}

/**
 * `plugins.lock.json` 的位置：**跟着插件目录走**。
 *
 * 指纹证明的是「这批产物没被改过」，所以它必须和产物在一起：
 * 插件挂到 `/plugins` 之后，lock 也应放在同一个卷上（`/plugins/plugins.lock.json`
 * 或卷根），否则会出现「校验的是镜像里那份清单、跑的是卷上那份代码」——
 * 被改过的插件就顺着这个缝上岗了。
 *
 * 顺序：`MEOW_LOCK_FILE` 显式指定 > 插件目录旁边那份（存在才用） > 房根下的默认。
 */
export function resolveLockFile(paths: HousePaths, pluginsDir: string): string {
  const explicit = process.env.MEOW_LOCK_FILE;
  if (explicit) return path.isAbsolute(explicit) ? explicit : path.resolve(paths.root, explicit);
  const beside = path.join(path.dirname(pluginsDir), 'plugins.lock.json');
  if (existsSync(beside)) return beside;
  return path.join(paths.root, 'plugins.lock.json');
}
