/**
 * 能力字符串 → 结构化权限。
 *
 * 内核只在 DataService / AiService / Outbox 三处单点校验，插件侧的
 * `PermissionSet.has()` 只是为了尽早失败（作者本地能跑通，内核也不会拒）。
 */

export type PermissionScope =
  | { type: 'data:read'; pattern: string }
  | { type: 'data:write'; key: string }
  | { type: 'ai:call' }
  | { type: 'net'; url: string }
  | { type: 'secret'; name: string };

export type Permission = PermissionScope & { raw: string };

export function parsePermission(raw: string): Permission | null {
  const text = raw.trim();
  if (text.length === 0) return null;

  if (text === 'ai:call') return { raw: text, type: 'ai:call' };

  const idx = text.indexOf(':');
  if (idx <= 0) return null;
  const head = text.slice(0, idx);
  const tail = text.slice(idx + 1);
  if (tail.length === 0) return null;

  switch (head) {
    case 'data': {
      // data:read:news-* / data:write:digest
      const sep = tail.indexOf(':');
      if (sep <= 0) return null;
      const verb = tail.slice(0, sep);
      const target = tail.slice(sep + 1);
      if (target.length === 0) return null;
      if (verb === 'read') return { raw: text, type: 'data:read', pattern: target };
      if (verb === 'write') return { raw: text, type: 'data:write', key: target };
      return null;
    }
    case 'net':
      return { raw: text, type: 'net', url: tail };
    case 'secret':
      return { raw: text, type: 'secret', name: tail };
    default:
      return null;
  }
}

/** 把 `news-*` 这类通配转成正则；只允许在末尾出现 `*`，避免写成任意通配。 */
function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const body = escaped.endsWith('*')
    ? `${escaped.slice(0, -1)}[^/]*`
    : escaped;
  return new RegExp(`^${body}$`);
}

export class PermissionSet {
  private readonly parsed: Permission[];

  constructor(raw: readonly string[]) {
    this.parsed = raw
      .map(parsePermission)
      .filter((item): item is Permission => item !== null);
  }

  /** 用于安装时打印授权清单 */
  list(): string[] {
    return this.parsed.map((p) => p.raw);
  }

  canReadData(key: string): boolean {
    return this.parsed.some(
      (p) => p.type === 'data:read' && patternToRegExp(p.pattern).test(key),
    );
  }

  canWriteData(key: string): boolean {
    return this.parsed.some((p) => p.type === 'data:write' && p.key === key);
  }

  canCallAi(): boolean {
    return this.parsed.some((p) => p.type === 'ai:call');
  }

  canReach(url: string): boolean {
    return this.parsed.some((p) => p.type === 'net' && url.startsWith(p.url));
  }

  canUseSecret(name: string): boolean {
    return this.parsed.some((p) => p.type === 'secret' && p.name === name);
  }
}
