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
