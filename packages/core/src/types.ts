/**
 * 内核内部共享类型。
 *
 * 这里只放「数据层与后续模块都要认」的最小集合，字段名与 schema 1 完全一致：
 * 老仓 `data/` 里的记录必须能被这些类型直接解析，不做改名、不做迁移。
 *
 * 插件作者不 import 这个文件 —— 插件面向 `@meow-house/sdk`（P2 起）。
 * 两边的记录类型将来由 sdk 再声明一份「契约视图」，内核与插件不共享实现。
 */

/** 记录所在区域。决定目录位置与谁可以写。 */
export type Zone = 'inbox' | 'channels' | 'outbox' | 'sent' | 'archive';

export type RecordStatus = 'raw' | 'ready' | 'pending' | 'sending' | 'sent' | 'failed';

export type Retention = 'short' | 'normal' | 'forever';

export type RecordPriority = 'urgent' | 'normal' | 'digest';

/** 一次投递的结果，落在记录 front matter 的 `deliveries` 里。 */
export interface Delivery {
  deliverer: string;
  target: string;
  status: 'sent' | 'failed';
  at: string;
  error?: string | null;
}

/** 一条记录 = 一个 markdown 文件 + 一段 front matter。 */
export interface DataRecord {
  schema: 1;
  id: string;
  zone: Zone;
  channel: string;
  agent: string;
  created_at: string;
  status: RecordStatus;
  retention: Retention;
  priority?: RecordPriority;
  deliver_at?: string | null;
  dedupe_key?: string | null;
  source_url?: string | null;
  tags: string[];
  supersedes?: string | null;
  deliveries: Delivery[];
  extra: Record<string, unknown>;
  /** 正文，不属于 front matter；落盘时作为 markdown body。 */
  body: string;
}

/** 数据层错误码。路由层据此映射 HTTP 状态（P1 第 5 段）。 */
export type DataErrorCode = 'forbidden' | 'duplicate' | 'not-found' | 'invalid';
