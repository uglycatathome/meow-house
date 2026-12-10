export { PLUGIN_API_VERSION, validateManifest } from './manifest.js';
export type {
  ManifestIssue,
  ManifestResult,
  PluginKind,
  PluginManifest,
} from './manifest.js';
export { PermissionSet, parsePermission } from './permissions.js';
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
