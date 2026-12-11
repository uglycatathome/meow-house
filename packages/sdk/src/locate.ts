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

/* ------------------------------------------------------------------ *
 * P9：两个扫描根（内置 / 外挂）
 * ------------------------------------------------------------------ */

export interface PluginRootLocation {
  /**
   * - `builtin`：跟着镜像走的那一份（`<root>/plugins/builtin`），锁是仓库里的
   *   `plugins.lock.json`。**永远不受环境变量影响**——门禁不能因为跑它的机器设了
   *   `MEOW_PLUGINS_DIR` 就去锁别的东西。
   * - `external`：卷上的第三方插件（`MEOW_PLUGINS_DIR`），锁在同一个卷上。
   */
  kind: 'builtin' | 'external';
  dir: string;
  lockFile: string;
}

export interface PluginRootsLocation {
  builtin: PluginRootLocation;
  /** 没配外挂根（或配成了内置那个目录）= null。绝大多数本地开发与测试都是 null。 */
  external: PluginRootLocation | null;
}

/** 路径比较要吃掉 Windows 的大小写与尾部分隔符差异。 */
function sameDir(a: string, b: string): boolean {
  const normalize = (value: string): string => {
    const resolved = path.resolve(value).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(a) === normalize(b);
}

/**
 * 两个扫描根的唯一解析口（内核、启动校验、CLI 三边共用）。
 *
 * ## 为什么分成两根
 *
 * P5 时内置插件整份挂到卷上，「改文案不重建镜像」很容易，代价是第三方插件与官方插件
 * 住在同一个目录、锁在同一份清单里：装一个第三方包会弄脏仓库门禁，`lock:check`
 * 从此永远红。P9 把它们分开：
 *
 * | 根 | 在哪 | 锁 | 谁写 |
 * | --- | --- | --- | --- |
 * | builtin | 镜像里（`<root>/plugins/builtin`） | `<root>/plugins.lock.json` | 仓库（`npm run lock`） |
 * | external | 卷上（`MEOW_PLUGINS_DIR`） | `MEOW_LOCK_FILE`，默认卷上 `plugins.lock.json` | `meow plugin add` |
 *
 * ## 同名怎么办：**拒绝**，不猜
 *
 * 两根出现同一个 id，内核直接拒绝启动并指出两条路径（房主能立刻看出「是我把内置目录
 * 整个挂上来了」还是「第三方包撞了官方 id」）。理由：第三方包悄悄顶掉内置猫，
 * 首页上还是同名猫、行为却换了，这是最难查的一类意外。要覆盖就改 id 或加 `@scope`。
 *
 * 顺带把 P5 的「整份内置挂卷」用法**退役**了：`MEOW_PLUGINS_DIR` 现在只放第三方，
 * 与内置同目录时按「只有一个根」处理（老部署不至于当场炸，但也起不到分离作用）。
 */
export function resolvePluginRoots(options: LocateOptions): PluginRootsLocation {
  const env = options.env ?? process.env;
  const builtinDir = options.defaultPluginsDir ?? path.join(options.root, 'plugins', 'builtin');
  const builtin: PluginRootLocation = {
    kind: 'builtin',
    dir: builtinDir,
    // 内置的锁**故意不读 MEOW_LOCK_FILE**：那个变量说的是卷上的那份。
    lockFile: path.join(options.root, 'plugins.lock.json'),
  };

  const raw = options.pluginsDir ?? env.MEOW_PLUGINS_DIR;
  if (!raw) return { builtin, external: null };

  const dir = resolveFrom(options.root, raw);
  // 老用法（把内置整份挂到卷上）：按单根处理，别让「同 id 拒绝」把它搞成启动失败
  if (sameDir(dir, builtinDir)) return { builtin, external: null };

  const explicit = options.lockFile ?? env.MEOW_LOCK_FILE;
  let lockFile: string;
  if (explicit) {
    lockFile = resolveFrom(options.root, explicit);
  } else {
    // 先看「卷上那份 lock」的老位置（<卷>/plugins.lock.json），再退回插件目录里面；
    // 无论哪种，都**不**回落到房根那份——那是内置的锁，混用就等于没锁。
    const beside = path.join(path.dirname(dir), 'plugins.lock.json');
    lockFile = existsSync(beside) ? beside : path.join(dir, 'plugins.lock.json');
  }

  return { builtin, external: { kind: 'external', dir, lockFile } };
}
