import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ActionLibrary } from '../agents/actions.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { EventLog } from '../logs/logger.js';
import type { HousePaths } from '../paths.js';
import type { ReloadCoordinator } from '../runtime/reload.js';
import type { AgentEventPort } from '../agents/runner.js';
import { ChangeError, referenceUsers, validateChanges, validateSharedChange, type FileChangeInput } from './guard.js';
import { ChangeStore } from './store.js';
import type { ChangeRecord, ChangeScope, ChangeSource, ChangeStatus } from './types.js';

export interface ProposeInput {
  actor: string;
  target: string;
  scope?: ChangeScope;
  source: ChangeSource;
  reason: string;
  files: FileChangeInput[];
  runId?: string | null;
  basedOnRun?: string | null;
}

export interface ListQuery {
  status?: ChangeStatus;
  scope?: ChangeScope;
  target?: string;
  actor?: string;
  limit?: number;
}

/** 同一只猫（或同一个共享 action）的变更必须排队：两笔同时应用会互相把补丁打歪。 */
const locks = new Map<string, Promise<unknown>>();

async function withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  locks.set(key, run.catch(() => undefined));
  return run;
}

function lockKey(record: ChangeRecord): string {
  return record.scope === 'shared' ? `shared:${record.target}` : record.target;
}

function hash(content: string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

async function readText(file: string): Promise<string> {
  return readFile(file, 'utf8');
}

async function writeAtomic(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, content, 'utf8');
  await rename(tmp, file);
}

/**
 * 变更服务：提案 → 审核/自动应用 → 回滚，全程留 before/after 与状态流水账。
 *
 * 三个不变量，别破坏：
 * 1. 应用前比对 `before_hash`——文件在提案后被改过就拒绝（`stale-change`），
 *    否则会把别人的修改覆盖掉；
 * 2. 应用后重新加载名册，并确认目标猫真的还能加载（`assertLoaded`）；
 * 3. 任何一步失败都要把已写入的文件恢复原样，再往外抛。
 */
export class ChangeService {
  private readonly store: ChangeStore;

  constructor(
    private readonly opts: {
      paths: HousePaths;
      /**
       * 「某只猫 / 某个动作插件在哪个目录」。P9 起插件可能来自内置或外挂两个扫描根，
       * 由 registry / library 按扫描结果回答；服务层不再拿根目录拼 `target`。
       */
      agentDir: (agentId: string) => string | undefined;
      actionDir: (actionId: string) => string | undefined;
      registry: AgentRegistry;
      library: ActionLibrary;
      reload: ReloadCoordinator;
      hub?: AgentEventPort;
      logs?: EventLog;
      now?: () => Date;
    },
  ) {
    this.store = new ChangeStore({ paths: opts.paths, now: opts.now });
  }

  private agentDirOf(target: string): string {
    const dir = this.opts.agentDir(target);
    if (!dir) throw new ChangeError('target-not-found', `目标猫 ${target} 不存在`, 404);
    return dir;
  }

  private actionDirOf(target: string): string {
    const dir = this.opts.actionDir(target);
    if (!dir) throw new ChangeError('action-not-found', `共享 action ${target} 不存在`, 404);
    return dir;
  }

  async propose(input: ProposeInput): Promise<ChangeRecord> {
    const scope = input.scope ?? 'agent';
    if (scope === 'shared') {
      await validateSharedChange({
        actionDir: this.actionDirOf(input.target),
        registry: this.opts.registry,
        library: this.opts.library,
        target: input.target,
        files: input.files,
      });
    } else {
      await validateChanges({
        agentDir: this.agentDirOf(input.target),
        registry: this.opts.registry,
        target: input.target,
        files: input.files,
      });
    }
    const id = this.store.newId();
    const createdAt = (this.opts.now ?? (() => new Date()))().toISOString();
    const files: ChangeRecord['files'] = [];
    for (const file of input.files) {
      const before = await readText(this.abs({ scope, target: input.target }, file.path));
      files.push({ path: file.path, before_hash: hash(before), after_hash: hash(file.content) });
      await this.store.writeBefore(id, file.path, before);
      await this.store.writeAfter(id, file.path, file.content);
    }
    const record: ChangeRecord = {
      schema: 1,
      scope,
      id,
      actor: input.actor,
      target: input.target,
      source: input.source,
      status: 'proposed',
      created_at: createdAt,
      reason: input.reason,
      based_on_run: input.basedOnRun ?? null,
      run_id: input.runId ?? null,
      files,
      reviewed_by: null,
      reviewed_at: null,
      note: null,
      verification: { run_id: null, status: null, at: null },
    };
    await this.store.create(record);
    this.opts.logs?.record(
      'change.proposed',
      {
        scope: record.scope,
        target: record.target,
        source: record.source,
        files: record.files.map((file) => file.path),
        reason: record.reason.slice(0, 200),
      },
      { agent: record.actor, runId: record.run_id ?? undefined },
    );
    this.opts.hub?.publish(
      'change.proposed',
      { id: record.id, actor: record.actor, target: record.target, fileCount: record.files.length, reason: record.reason },
      { adminOnly: true },
    );
    return record;
  }

  async apply(id: string, by: string, options: { auto?: boolean } = {}): Promise<ChangeRecord> {
    const record = await this.get(id);
    if (record.status !== 'proposed') {
      throw new ChangeError('invalid-status', `当前状态 ${record.status} 不能应用`, 409);
    }
    return withLock(lockKey(record), () => this.applyLocked(record, by, options.auto === true));
  }

  private async applyLocked(record: ChangeRecord, by: string, auto: boolean): Promise<ChangeRecord> {
    const backups: Array<{ rel: string; content: string }> = [];
    try {
      for (const file of record.files) {
        const content = await readText(this.abs(record, file.path));
        if (hash(content) !== file.before_hash) {
          throw new ChangeError('stale-change', '文件在提案后已被修改', 409);
        }
        backups.push({ rel: file.path, content });
      }
      for (const backup of backups) await this.store.writeBefore(record.id, backup.rel, backup.content);
      for (const file of record.files) {
        await writeAtomic(this.abs(record, file.path), await this.store.readAfter(record.id, file.path));
      }
      const impacted = record.scope === 'shared' ? referenceUsers(this.opts.registry, record.target) : [];
      await this.opts.reload.reloadAgents();
      this.assertLoaded(record, impacted);

      const at = new Date().toISOString();
      const applied: ChangeRecord = { ...record, status: 'applied', reviewed_by: by, reviewed_at: at, note: null };
      await this.store.save(applied);
      await this.store.appendHistory(record.id, { at, status: 'applied', by });
      this.opts.logs?.record(
        'change.applied',
        { scope: record.scope, target: record.target, source: record.source, status: 'applied', impacted },
        { agent: record.actor, runId: record.run_id ?? undefined },
      );
      this.opts.hub?.publish(
        'change.applied',
        { id: record.id, target: record.target, source: record.source, status: 'applied' },
        { adminOnly: true },
      );
      return applied;
    } catch (error) {
      for (const backup of backups) {
        await writeAtomic(this.abs(record, backup.rel), backup.content).catch(() => undefined);
      }
      await this.opts.reload.reloadAgents().catch(() => undefined);
      const at = new Date().toISOString();
      const note = error instanceof Error ? error.message : String(error);
      // 人工审核的应用失败要留在 proposed 让人重试；自动修复失败才置 failed
      const status: ChangeStatus = auto ? 'failed' : record.status;
      const next: ChangeRecord = { ...record, status, note };
      await this.store.save(next);
      await this.store.appendHistory(record.id, { at, status, by, note });
      this.opts.logs?.record(
        'change.failed',
        { action: 'apply', scope: record.scope, target: record.target, status, error: note.slice(0, 300) },
        { level: 'error', agent: record.actor, runId: record.run_id ?? undefined },
      );
      this.opts.hub?.publish(
        'change.applied',
        { id: record.id, target: record.target, source: record.source, status },
        { adminOnly: true },
      );
      throw error;
    }
  }

  async reject(id: string, by: string, note: string): Promise<ChangeRecord> {
    if (!note.trim()) throw new ChangeError('note-required', '驳回必须填写原因');
    const record = await this.get(id);
    if (record.status !== 'proposed') {
      throw new ChangeError('invalid-status', `当前状态 ${record.status} 不能驳回`, 409);
    }
    const at = new Date().toISOString();
    const next: ChangeRecord = { ...record, status: 'rejected', reviewed_by: by, reviewed_at: at, note };
    await this.store.save(next);
    await this.store.appendHistory(id, { at, status: 'rejected', by, note });
    this.opts.logs?.record('change.rejected', { scope: record.scope, target: record.target, by, note: note.slice(0, 200) });
    this.opts.hub?.publish('change.rejected', { id, target: record.target, by, note }, { adminOnly: true });
    return next;
  }

  async rollback(id: string, by: string): Promise<ChangeRecord> {
    const record = await this.get(id);
    if (record.status !== 'applied') {
      throw new ChangeError('invalid-status', `当前状态 ${record.status} 不能回滚`, 409);
    }
    return withLock(lockKey(record), async () => {
      const current: Array<{ rel: string; content: string }> = [];
      for (const file of record.files) {
        const content = await readText(this.abs(record, file.path));
        if (hash(content) !== file.after_hash) {
          throw new ChangeError('conflict', '文件在应用后又被修改，不能回滚', 409);
        }
        current.push({ rel: file.path, content });
      }
      try {
        const impacted = record.scope === 'shared' ? referenceUsers(this.opts.registry, record.target) : [];
        for (const file of record.files) {
          await writeAtomic(this.abs(record, file.path), await this.store.readBefore(id, file.path));
        }
        await this.opts.reload.reloadAgents();
        this.assertLoaded(record, impacted, '回滚后');
      } catch (error) {
        for (const file of current) {
          await writeAtomic(this.abs(record, file.rel), file.content).catch(() => undefined);
        }
        await this.opts.reload.reloadAgents().catch(() => undefined);
        this.opts.logs?.record(
          'change.failed',
          {
            action: 'rollback',
            scope: record.scope,
            target: record.target,
            error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
          },
          { level: 'error', agent: record.actor },
        );
        throw error;
      }
      const at = new Date().toISOString();
      const next: ChangeRecord = { ...record, status: 'rolled-back', reviewed_by: by, reviewed_at: at };
      await this.store.save(next);
      await this.store.appendHistory(id, { at, status: 'rolled-back', by });
      this.opts.logs?.record(
        'change.rolled-back',
        { scope: record.scope, target: record.target, by },
        { level: 'warn', agent: record.actor },
      );
      this.opts.hub?.publish('change.rolled-back', { id, target: record.target, by }, { adminOnly: true });
      return next;
    });
  }

  async setVerification(id: string, runId: string, status: string): Promise<void> {
    const record = await this.get(id);
    const at = new Date().toISOString();
    await this.store.save({ ...record, verification: { run_id: runId, status, at } });
    await this.store.appendHistory(id, { at, status: record.status, by: 'system', note: `验证 ${status}` });
    this.opts.logs?.record(
      'change.verification',
      { scope: record.scope, target: record.target, status, run_id: runId },
      { level: status === 'success' ? 'info' : 'warn', agent: record.actor, runId },
    );
    this.opts.hub?.publish('change.verification', { id, target: record.target, status, runId }, { adminOnly: true });
  }

  /** 24 小时内自动修复了几次：医生猫按它限流，避免反复改同一只猫。 */
  async countAutoFixes(target: string, windowMs: number): Promise<number> {
    const since = Date.now() - windowMs;
    const records = await this.store.list();
    return records.filter(
      (record) =>
        record.actor === 'doctor-cat' &&
        record.target === target &&
        (record.status === 'applied' || record.status === 'failed') &&
        Date.parse(record.created_at) >= since,
    ).length;
  }

  async get(id: string): Promise<ChangeRecord> {
    const record = await this.store.get(id);
    if (!record) throw new ChangeError('not-found', '变更不存在', 404);
    return { ...record, scope: record.scope ?? 'agent' };
  }

  async list(query: ListQuery = {}): Promise<ChangeRecord[]> {
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const records = await this.store.list();
    // 指定 target 默认按猫查；共享库要显式给 scope: 'shared'
    const scope = query.scope ?? (query.target ? 'agent' : undefined);
    return records
      .map((record) => ({ ...record, scope: record.scope ?? 'agent' }))
      .filter((record) => (scope ? record.scope === scope : true))
      .filter((record) => (query.status ? record.status === query.status : true))
      .filter((record) => (query.target ? record.target === query.target : true))
      .filter((record) => (query.actor ? record.actor === query.actor : true))
      .slice(0, limit);
  }

  async impacted(actionId: string): Promise<Array<{ agentId: string; mode: 'reference' }>> {
    return referenceUsers(this.opts.registry, actionId).map((agentId) => ({ agentId, mode: 'reference' as const }));
  }

  async readFileContent(id: string, relative: string): Promise<{ before: string; after: string }> {
    await this.get(id);
    return {
      before: await this.store.readBefore(id, relative),
      after: await this.store.readAfter(id, relative),
    };
  }

  private abs(record: { scope: ChangeScope; target: string }, relative: string): string {
    // 目标可能来自内置根或外挂根：问扫描结果，不拿一个根去拼
    const base =
      record.scope === 'shared' ? this.opts.actionDir(record.target) : this.opts.agentDir(record.target);
    if (!base) {
      throw new ChangeError(
        record.scope === 'shared' ? 'action-not-found' : 'target-not-found',
        `找不到 ${record.target} 的插件目录`,
        404,
      );
    }
    return path.join(base, relative);
  }

  /**
   * 应用/回滚后确认目标真的还能加载。
   * 只看 `loadError` 不够：共享 prompt 改动会连累所有引用它的猫，必须逐个查。
   */
  private assertLoaded(record: ChangeRecord, impacted: string[], stage = ''): void {
    if (record.scope === 'shared') {
      const broken = impacted
        .map((id) => ({ id, error: this.opts.registry.loadError(id) }))
        .filter((item) => item.error);
      if (broken.length > 0) {
        const detail = broken.map((item) => `${item.id}: ${item.error}`).join('；');
        throw new ChangeError('invalid-impact', `${stage}引用猫加载失败：${detail}`, 422);
      }
      return;
    }
    const error = this.opts.registry.loadError(record.target);
    if (error) throw new ChangeError('invalid-target', `${stage}目标猫校验失败: ${error}`, 422);
  }
}
