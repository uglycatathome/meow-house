export { buildApp } from './app.js';
export type { BuildAppOptions } from './app.js';
export { resolveHousePaths } from './paths.js';
export type { HousePaths } from './paths.js';

/** 数据格式（schema 1）。插件侧不直接用这些类型，见 types.ts 顶部说明。 */
export type {
  DataErrorCode,
  DataRecord,
  Delivery,
  RecordPriority,
  RecordStatus,
  Retention,
  Zone,
} from './types.js';

export { parseMd, readMd, writeMd } from './lib/mdFile.js';
export type { MdDocument } from './lib/mdFile.js';
export {
  compactDate,
  hhmmss,
  newRecordId,
  newRunId,
  slugify,
  toIsoString,
  ym,
  ymd,
} from './lib/ids.js';

export { ConfigStore } from './config/configStore.js';
export type { ConfigStoreOptions, ResolvedProvider } from './config/configStore.js';
export { decryptSecret, encryptSecret, maskSecret } from './config/secrets.js';
export {
  channelSchema,
  channelsFileSchema,
  providerSchema,
  providersFileSchema,
  siteFileSchema,
  sourceSchema,
  sourcesFileSchema,
  userSchema,
  usersFileSchema,
} from './config/schemas.js';
export type {
  ChannelConfig,
  ProviderConfig,
  SiteConfig,
  SourceConfig,
  UserConfig,
} from './config/schemas.js';
export { delivererSchema, deliverersFileSchema } from './config/deliverers.js';
export type { Deliverer, ResolvedDeliverer } from './config/deliverers.js';
export {
  maskTarget,
  saveSubscription,
  subscriptionSchema,
  subscriptionsFileSchema,
  viewForAdmin,
  viewForOwner,
} from './config/subscriptions.js';
export type { Subscription } from './config/subscriptions.js';

export { DataError, DataService } from './data/dataService.js';
export type { DataServiceOptions, IoPermission } from './data/dataService.js';
export { DedupeIndex } from './data/dedupe.js';
export { Indexer } from './data/indexer.js';
export type { IndexChannel, IndexerOptions } from './data/indexer.js';
export { runHousekeeping } from './data/housekeeping.js';
export type { HousekeepingOptions, HousekeepingResult } from './data/housekeeping.js';
export {
  firstHeading,
  parseRecord,
  recordDir,
  recordFilePath,
  recordFrontMatterSchema,
  serializeRecord,
} from './data/records.js';
export type { ParsedRecord, RecordInput, RecordPathInfo } from './data/records.js';
