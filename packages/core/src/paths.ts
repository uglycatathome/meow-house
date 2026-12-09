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
  };
}
