import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * 「插件装在哪、指纹清单在哪」的**唯一解析口**（内核与安装器共用）。
 *
 * 为什么必须只有一份（P5 的教训）：插件从「镜像内容」变成「挂载卷里的东西」之后，
 * 内核加载（`createHouse`）、启动校验（`verifyLock`）与安装器（`meow plugin add`）
 * 三边必须读同一个目录。任何一边自己拼路径，就会出现「校验的是镜像里那份、
 * 跑的是卷上那份」——被改过的插件顺着这个缝上岗。
 *
 * 相对路径一律按房根解析：卷挂载点常写成 `./plugins`。
 */
export interface PluginLocation {
  /** 插件扫描根（唯一一个：内核目前只扫一个目录） */
  pluginsDir: string;
  /** 指纹清单路径 */
  lockFile: string;
}

export interface LocateOptions {
  /** 房根 */
  root: string;
  /** 插件目录默认值；内核传 `<root>/plugins/builtin` */
  defaultPluginsDir?: string;
  /** 显式覆盖（优先级最高） */
  pluginsDir?: string;
  /** 显式覆盖 lock 路径（优先级最高） */
  lockFile?: string;
  /** 默认 `process.env`，测试可注入 */
  env?: NodeJS.ProcessEnv;
}

function resolveFrom(root: string, raw: string): string {
  return path.isAbsolute(raw) ? raw : path.resolve(root, raw);
}

export function resolvePluginLocation(options: LocateOptions): PluginLocation {
  const env = options.env ?? process.env;
  const raw = options.pluginsDir ?? env.MEOW_PLUGINS_DIR;
  const pluginsDir = raw
    ? resolveFrom(options.root, raw)
    : (options.defaultPluginsDir ?? path.join(options.root, 'plugins', 'builtin'));

  const explicit = options.lockFile ?? env.MEOW_LOCK_FILE;
  if (explicit) {
    return { pluginsDir, lockFile: resolveFrom(options.root, explicit) };
  }

  // 指纹证明的是「这批产物没被改过」，所以它默认跟着产物走：
  // 插件挂到 /plugins 之后，lock 也在同一个卷上，而不是镜像深处那一份。
  const beside = path.join(path.dirname(pluginsDir), 'plugins.lock.json');
  return {
    pluginsDir,
    lockFile: existsSync(beside) ? beside : path.join(options.root, 'plugins.lock.json'),
  };
}
