/**
 * 能力字符串 → 结构化权限。
 *
 * 内核只在 DataService / AiService / Outbox 三处单点校验，插件侧的
 * `PermissionSet.has()` 只是为了尽早失败（作者本地能跑通，内核也不会拒）。
 */

export type PermissionScope =
  | { type: 'data:read'; pattern: string }
  | { type: 'data:write'; pattern: string }
  | { type: 'ai:call' }
  | { type: 'net'; url: string }
  | { type: 'secret'; name: string }
  | { type: 'outbox'; action: 'read' | 'write' | 'deliver' };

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
      // data:read:news-* / data:write:digest / data:write:{{channelPrefix}}-invest
      const sep = tail.indexOf(':');
      if (sep <= 0) return null;
      const verb = tail.slice(0, sep);
      const target = tail.slice(sep + 1);
      if (target.length === 0) return null;
      // 读写都按模式处理：io 里允许写 `news-*`，写侧只认精确名会让同一条规则
      // 在两边行为不同（读放行、写拒绝），是最容易出错的那种不对称。
      if (verb === 'read') return { raw: text, type: 'data:read', pattern: target };
      if (verb === 'write') return { raw: text, type: 'data:write', pattern: target };
      return null;
    }
    case 'net':
      return { raw: text, type: 'net', url: tail };
    case 'secret':
      return { raw: text, type: 'secret', name: tail };
    case 'outbox': {
      // outbox:read（查批次）/ outbox:write（入队）/ outbox:deliver（真发出去）
      if (tail === 'read' || tail === 'write' || tail === 'deliver') {
        return { raw: text, type: 'outbox', action: tail };
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * 把 `news-*` 这类通配转成正则。
 *
 * 支持 `*` 与 `?`，位置不限（`news-*-daily` 也算数）。频道名只允许 `[a-z0-9-]`，
 * 不会出现 `/`，所以 `*` 直接展开成 `.*` 就够——不用像路径通配那样防跨层。
 */
function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

/** 同一个模式会被反复匹配（每个频道一次），编译结果缓存起来。 */
const regexCache = new Map<string, RegExp>();

function matches(pattern: string, value: string): boolean {
  if (pattern === value) return true;
  if (!pattern.includes('*') && !pattern.includes('?')) return false;
  let regex = regexCache.get(pattern);
  if (!regex) {
    regex = patternToRegExp(pattern);
    regexCache.set(pattern, regex);
  }
  return regex.test(value);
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

  /** 解析不了的权限串。调用方决定是报错还是忽略；内核加载清单时应当报错。 */
  static unknown(raw: readonly string[]): string[] {
    return raw.filter((item) => parsePermission(item) === null);
  }

  canReadData(key: string): boolean {
    return this.parsed.some((p) => p.type === 'data:read' && matches(p.pattern, key));
  }

  canWriteData(key: string): boolean {
    return this.parsed.some((p) => p.type === 'data:write' && matches(p.pattern, key));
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

  canOutbox(action: 'read' | 'write' | 'deliver'): boolean {
    return this.parsed.some((p) => p.type === 'outbox' && p.action === action);
  }
}
