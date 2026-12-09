import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { readMd, writeMd } from '../lib/mdFile.js';
import type { HousePaths } from '../paths.js';
import type { Role } from './types.js';

export interface SessionRow {
  sid: string;
  username: string;
  role: Role;
  expires_at: string;
}

const TTL_MS = 7 * 24 * 3600 * 1000;

/**
 * 登录会话。
 *
 * 落 `runtime/sessions.md`（挂载卷），不落 `data/`：会话是运行态，
 * 不该混进「记录/日志」里被 housekeeping 扫到，也不该出现在数据导出里。
 *
 * 存的是 sid 明文——它不是口令，只是随机会话号；服务端本来就要能反查。
 */
export class SessionStore {
  private readonly sessions = new Map<string, SessionRow>();

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    this.sessions.clear();
    try {
      const { data } = await readMd(this.file);
      const rows = Array.isArray(data.sessions) ? (data.sessions as SessionRow[]) : [];
      for (const row of rows) {
        if (row && typeof row.sid === 'string') this.sessions.set(row.sid, row);
      }
    } catch {
      // 没有会话文件、内容坏了都当成空：让人重新登录一次比启动失败好
    }
  }

  async create(user: { username: string; role: Role }, now = new Date()): Promise<{ sid: string; expiresAt: string }> {
    const sid = randomBytes(24).toString('base64url');
    const expiresAt = new Date(now.getTime() + TTL_MS).toISOString();
    this.sessions.set(sid, { sid, username: user.username, role: user.role, expires_at: expiresAt });
    await this.save();
    return { sid, expiresAt };
  }

  /** 过期的当场删掉再返回 undefined——不然「过期会话」会在内存里越积越多。 */
  read(sid: string, now = new Date()): SessionRow | undefined {
    const row = this.sessions.get(sid);
    if (!row) return undefined;
    if (new Date(row.expires_at).getTime() <= now.getTime()) {
      this.sessions.delete(sid);
      return undefined;
    }
    return row;
  }

  async destroy(sid: string): Promise<void> {
    if (!this.sessions.delete(sid)) return;
    await this.save();
  }

  async prune(now = new Date()): Promise<number> {
    let removed = 0;
    for (const [sid, row] of this.sessions) {
      if (new Date(row.expires_at).getTime() <= now.getTime()) {
        this.sessions.delete(sid);
        removed += 1;
      }
    }
    if (removed > 0) await this.save();
    return removed;
  }

  private async save(): Promise<void> {
    await writeMd(this.file, { schema: 1, kind: 'sessions', sessions: [...this.sessions.values()] });
  }
}

export function sessionFilePath(paths: HousePaths): string {
  return path.join(paths.runtime, 'sessions.md');
}
