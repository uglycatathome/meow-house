/**
 * 插件指纹表 —— 内核侧入口。
 *
 * 实现在 `@meow-house/sdk`（`lockfile.ts`），这里只做转出：`meow plugin add` 装完插件
 * 必须算出与内核**逐字节相同**的指纹，否则下次启动就会被判成「被改动过」。
 * 让安装器依赖整个内核（fastify / esbuild）来拿这一个函数是不合理的，
 * 所以口径下沉到 SDK，两边共用一份实现。
 *
 * 内核自己的策略仍留在调用方：`main.ts` 决定 problems 非空就拒绝启动、
 * missing 只报警告；这个模块只回答「磁盘与 lock 是否一致」。
 */
export {
  LOCKFILE_VERSION,
  buildLock,
  hashPluginDir,
  renderLock,
  scanPlugins,
  verifyLock,
  writeLock,
  type LockCheck,
  type LockedPlugin,
  type PluginLock,
} from '@meow-house/sdk';
