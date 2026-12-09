/** 变更（医生猫/管家提交的文件修改）的共享类型。字段名与老仓 `data/audit/changes` 一致。 */

export type ChangeStatus = 'proposed' | 'applied' | 'rejected' | 'failed' | 'rolled-back';
export type ChangeSource = 'auto' | 'butler';
export type ChangeScope = 'agent' | 'shared';

export interface ChangeFile {
  path: string;
  before_hash: string;
  after_hash: string;
}

export interface ChangeRecord {
  schema: 1;
  scope: ChangeScope;
  id: string;
  /** 提交者（猫的 id） */
  actor: string;
  /** 作用对象：agent 是猫 id，shared 是 action id */
  target: string;
  source: ChangeSource;
  status: ChangeStatus;
  created_at: string;
  reason: string;
  based_on_run: string | null;
  run_id: string | null;
  files: ChangeFile[];
  reviewed_by: string | null;
  reviewed_at: string | null;
  note: string | null;
  verification: { run_id: string | null; status: string | null; at: string | null };
}
