export {
  PLUGIN_API_DEPRECATIONS,
  PLUGIN_API_VERSION,
  SCENE_ROOMS,
  SUPPORTED_PLUGIN_API_VERSIONS,
  apiDeprecation,
  pluginRelativePathProblem,
  validateManifest,
} from './manifest.js';
export type {
  ManifestIssue,
  ManifestResult,
  PluginApiDeprecation,
  PluginApiVersion,
  PluginCopy,
  PluginDelivererSpec,
  PluginKind,
  PluginManifest,
  SceneRoom,
} from './manifest.js';
export { DeferredDeliveryError } from './deliverer.js';
export type { DelivererContext, DelivererHandler, DelivererInput } from './deliverer.js';
export { readManifestFile } from './manifestFile.js';
export type { PluginManifestRead } from './manifestFile.js';
export {
  LOCKFILE_VERSION,
  buildLock,
  hashPluginDir,
  readLock,
  renderLock,
  scanPlugins,
  verifyLock,
  writeLock,
} from './lockfile.js';
export type { LockCheck, LockedPlugin, PluginLock } from './lockfile.js';
export { PermissionSet, parsePermission, SECRET_NAME_PATTERN } from './permissions.js';
export type { Permission, PermissionScope } from './permissions.js';
export { createHostClient } from './client.js';
export type {
  AiCallRequest,
  AiCallResult,
  HostClient,
  HostClientOptions,
} from './client.js';

export { decodeEntities, parseFeed } from './feed.js';
export type { FeedItem } from './feed.js';

export { CATEGORY_LABELS, renderDigest } from './digest.js';
export type { DigestItem } from './digest.js';
export { parseJsonLoose } from './json.js';
export { ctx, runPromptAction } from './ctx.js';
export type { SdkRecord, SdkSource } from './ctx.js';
export { currentBinding, withRunBinding } from './run.js';
export type { HostCall, HostCallOptions, RunActionInfo, RunBinding } from './run.js';
export { resolvePluginLocation, resolvePluginRoots } from './locate.js';
export type {
  LocateOptions,
  PluginLocation,
  PluginRootLocation,
  PluginRootsLocation,
} from './locate.js';
