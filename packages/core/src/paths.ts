import path from 'node:path';
import { resolvePluginRoots, type PluginRootLocation } from '@meow-house/sdk';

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
 * 插件扫描根：**内置（镜像）与外挂（卷）分开**，见 {@link resolvePluginRoots}。
 *
 * 两个消费者必须读同一个解析结果——`createHouse()`（加载）与 `main.ts` 的
 * `verifyLock()`（启动前校验指纹）——否则会出现「校验的是镜像里那份、跑的是卷上那份」，
 * 被改过的插件悄悄上岗。相对路径按房根解析：卷挂载点常写成 `./plugins` 这种形式。
 */
export function resolveRoots(
  paths: HousePaths,
  override?: { pluginsDir?: string; lockFile?: string },
): { builtin: PluginRootLocation; external: PluginRootLocation | null } {
  return resolvePluginRoots({
    root: paths.root,
    defaultPluginsDir: paths.plugins,
    ...(override?.pluginsDir ? { pluginsDir: override.pluginsDir } : {}),
    ...(override?.lockFile ? { lockFile: override.lockFile } : {}),
  });
}

/** 一根都没有的顺序：内置在前，外挂在后（加载顺序即「谁先占住 id」）。 */
export function rootDirs(roots: { builtin: PluginRootLocation; external: PluginRootLocation | null }): string[] {
  return roots.external ? [roots.builtin.dir, roots.external.dir] : [roots.builtin.dir];
}
