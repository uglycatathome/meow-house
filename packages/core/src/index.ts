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

export { AiService, AiBudgetExceededError, estimateCostUsd } from './ai/aiService.js';
export type { AiPricing, AiServiceOptions, ChatInput, ChatMessage, ChatResult } from './ai/aiService.js';
export { AiUsageLedger } from './ai/usage.js';
export type { AiUsageLedgerOptions, AiUsageMonth } from './ai/usage.js';

export { EventBus } from './events/bus.js';
export type { InternalEvent, InternalEventHandler } from './events/bus.js';

export { LogStore, localDate } from './logs/store.js';
export type { AgentRunStat, LogEntry, LogLevel, LogQuery, LogStats, LogStoreOptions } from './logs/store.js';
export { EventLog } from './logs/logger.js';
export type { RecordOptions } from './logs/logger.js';

export { HealthReporter, buildHealthReport, extractAttention } from './health/reporter.js';
export type { HealthOutboxPort, HealthReporterOptions, HealthRunResult, HealthStatus } from './health/reporter.js';
export { collectHealth } from './health/status.js';
export type { HealthDeps, HealthPayload, RunningAgentsPort } from './health/status.js';

export { DeliveryDeferredError, MAX_ATTEMPTS, OutboxService } from './delivery/outbox.js';
export type { DeliverOptions, OutboxBatch, OutboxInput, OutboxServiceOptions } from './delivery/outbox.js';
export { DELIVERY_AGENT, deliveryCron } from './delivery/cron.js';
export type { DeliverySchedule } from './delivery/cron.js';
export { deliveryTitle, headingDate } from './delivery/titles.js';
export type { TitleBatch } from './delivery/titles.js';
export { sendWithDeliverer } from './delivery/senders.js';
export type { Message } from './delivery/senders.js';
export { pickOverdue, startDeliveryWatchdog } from './delivery/watchdog.js';
export type { DeliveryWatchdog, DeliveryWatchdogOptions } from './delivery/watchdog.js';

export { ActionLibrary } from './agents/actions.js';
export type { ActionLibraryOptions } from './agents/actions.js';
export { CopyService } from './agents/copy.js';
export type { CopyMeta, CopyServiceOptions } from './agents/copy.js';
export { AgentRegistry } from './agents/registry.js';
export type { AgentRegistryOptions } from './agents/registry.js';
export { AgentRunner, clipOutput, MAX_OUTPUT, runsDir, summarizeFailure } from './agents/runner.js';
export type {
  ActionExecutor,
  ActionHandler,
  ActionRunHooks,
  AgentEventPort,
  AgentRunnerOptions,
  LastRun,
  RunOptions,
  RunResult,
} from './agents/runner.js';
export { AgentStateStore } from './agents/state.js';
export { classifyRunHistory, expectedFirstRunToday, Scheduler } from './agents/scheduler.js';
export type {
  AgentRegistryPort,
  AgentRunnerPort,
  RunHistory,
  SchedulerOptions,
} from './agents/scheduler.js';
export { actionSchema, agentSchema, roomSchema } from './agents/schema.js';
export type {
  ActionAiDefaults,
  ActionInstance,
  ActionMeta,
  ActionMode,
  ActionOnError,
  ActionParam,
  ActionParamType,
  ActionRunState,
  AgentMetaV3,
  AgentRuntimeState,
  AgentTrigger,
  CatMeta,
  CatState,
  ResolvedAction,
  RoomId,
  RunStatus,
  RunUsage,
  TriggerType,
} from './agents/types.js';
