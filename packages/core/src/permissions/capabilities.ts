import { parsePermission, PermissionSet } from '@meow-house/sdk';

/**
 * 权限收敛层：**一份匹配器，三处单点闸门**。
 *
 * 老仓把权限散在七八个地方（`io.read` 判一次、`io.write` 判一次、路由里再判一次、
 * `channelExists` 又是另一套），结果是「路由允许、服务层也允许、某个旁路忘了判」。
 * P3 把判断收成这一个类，`DataService` / `AiService` / `Outbox` 各自在入口调它；
 * 路由不再自己判，只负责把拒绝翻译成 403 并让 `internal.denied` 落一条。
 *
 * ## 数据权限的源头是 `action.md` 的 io，不是清单
 *
 * 清单里的 `data:write:{{channelPrefix}}-invest` 是**模板**——安装时要给用户看
 * 「它会写 invest 那一族频道」，而运行时只有参数填完才知道具体是哪个频道。
 * 所以运行时以 `ResolvedAction.io`（已展开）为准，清单的 data 串只用于展示授权清单。
 * 其余能力（`ai:call` / `net:` / `outbox:` / `secret:`）没有模板，直接读清单。
 *
 * ## 没有清单的插件是「内核信任的」
 *
 * `requireManifest` 只在内置插件目录打开（见 `house.ts`），测试夹具与老目录可以没有
 * `plugin.json`，此时给 {@link CapabilitySet.trusted}。这是有意的放宽：P2 之前
 * 的动作没有清单，突然收紧会让「装配对不对」和「权限配没配」两件事混在一起。
 * 第三方分发一律要有清单（安装器把关），所以放宽不会漏到外部插件上。
 */

export class PermissionError extends Error {
  readonly code = 'forbidden';
  /** 让 Fastify 直接回 403（内部路由的 `internal.denied` 靠状态码分类）。 */
  readonly statusCode = 403;

  constructor(
    readonly agentId: string,
    readonly capability: string,
    readonly target: string,
    message: string,
  ) {
    super(message);
    this.name = 'PermissionError';
  }
}

/** 一次运行里「谁在做事」。内核自己做事（清理、看门狗）不传 actor。 */
export interface Actor {
  agentId: string;
  capabilities: CapabilitySet;
}

/** 构造 actor 的宽松入参：老代码传 `{agentId, io}`，新代码传 `{agentId, capabilities}`。 */
export interface ActorInput {
  agentId: string;
  capabilities?: CapabilitySet;
  io?: { read: string[]; write: string[] };
}

export function actorOf(input: ActorInput | Actor): Actor {
  const capabilities = input.capabilities;
  if (capabilities) return { agentId: input.agentId, capabilities };
  const io = (input as ActorInput).io;
  // 只给了 io 的调用方（老代码、测试夹具）就拿数据权限：ai/outbox 一律没有，
  // 因为它们在那条路径上本来也不该用——想要它们得显式构造 CapabilitySet。
  return {
    agentId: input.agentId,
    capabilities: CapabilitySet.forData({ read: io?.read ?? [], write: io?.write ?? [] }),
  };
}

export interface CapabilitySource {
  /** 已展开的读写频道（来自 action.md 的 io） */
  io: { read: string[]; write: string[] };
  /** 清单里的权限串；没有清单时传 undefined */
  permissions?: string[];
}

export class CapabilitySet {
  /** 可信（内核自己或没有清单的老插件）：除显式拒绝外全部放行。 */
  readonly trusted: boolean;
  private readonly permissions: PermissionSet;
  private readonly readPatterns: string[];
  private readonly writePatterns: string[];

  private constructor(trusted: boolean, io: { read: string[]; write: string[] }, permissions: PermissionSet) {
    this.trusted = trusted;
    this.permissions = permissions;
    this.readPatterns = [...io.read];
    this.writePatterns = [...io.write];
  }

  /** 没有清单、由内核信任的那一类（测试夹具、P2 前的老目录）。 */
  static unrestricted(): CapabilitySet {
    return new CapabilitySet(true, { read: [], write: [] }, new PermissionSet([]));
  }

  static from(source: CapabilitySource): CapabilitySet {
    // 有清单 = 受管插件：**按清单说话**，清单说没权限就是没权限。
    // 没清单（老目录/测试夹具）= 内核信任的，放过所有判断。
    if (source.permissions === undefined) return CapabilitySet.unrestricted();
    return new CapabilitySet(false, source.io, new PermissionSet(source.permissions));
  }

  /** 只为数据权限构造（不涉及清单的场合，比如名册展示）。 */
  static forData(io: { read: string[]; write: string[] }): CapabilitySet {
    return new CapabilitySet(false, io, new PermissionSet([]));
  }

  canReadData(channel: string): boolean {
    if (this.trusted) return true;
    return this.readPatterns.some((pattern) => wildcard(pattern, channel));
  }

  canWriteData(channel: string): boolean {
    if (this.trusted) return true;
    return this.writePatterns.some((pattern) => wildcard(pattern, channel));
  }

  canCallAi(): boolean {
    if (this.trusted) return true;
    return this.permissions.canCallAi();
  }

  /**
   * 能不能读**这一把**命名密钥。
   *
   * 只认精确名字（不认 `*`）：`secret:*` 等于「房主登记过的钥匙我全要」，
   * 是这份权限表里唯一无法用「少写一项就做不到」兜住的那种授权，所以干脆不给这个写法
   * ——名字里也不允许出现 `*`（见 `namedSecrets.ts` 的 SECRET_NAME_PATTERN）。
   */
  canUseSecret(name: string): boolean {
    if (this.trusted) return true;
    return this.permissions.canUseSecret(name);
  }

  canReach(url: string): boolean {
    if (this.trusted) return true;
    return this.permissions.canReach(url);
  }

  /**
   * 联网范围（给子进程里那道闸门用）。
   *
   * 返回清单里 `net:` 的前缀串（`https://api.example.com` 这一截）；
   * `null` = 没有清单、内核信任的插件，闸门不装。
   * 空数组 = 声明了插件身份但一条 net 都没给 → 一个出口都不许。
   *
   * 与 {@link canReach} 的区别：那个回答「这个 URL 行不行」，这个回答
   * 「把这个插件放进子进程时该给它多大出口」——子进程里提前不知道会访问哪些 URL。
   */
  netScope(): string[] | null {
    if (this.trusted) return null;
    const scope: string[] = [];
    for (const raw of this.permissions.list()) {
      const permission = parsePermission(raw);
      if (permission?.type === 'net') scope.push(permission.url);
    }
    return scope;
  }

  canOutbox(action: 'read' | 'write' | 'deliver'): boolean {
    if (this.trusted) return true;
    return this.permissions.canOutbox(action);
  }

  /** 声明的可读范围（已展开的频道模式）。空数组 = 一个频道都读不到。 */
  readScope(): string[] {
    return [...this.readPatterns];
  }

  writeScope(): string[] {
    return [...this.writePatterns];
  }

  /** 授权清单的展示串（安装器 / 403 响应里回显，便于排障）。 */
  list(): string[] {
    return this.permissions.list();
  }
}

/** 与 SDK 同一套通配：`*` 任意长、`?` 单字符，位置不限。 */
function wildcard(pattern: string, value: string): boolean {
  if (pattern === value || pattern === '*') return true;
  if (!pattern.includes('*') && !pattern.includes('?')) return false;
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(value);
}

/* ------------------------------------------------------------------ *
 * 四个断言：唯一的抛错入口，服务层与路由都从这里走
 * ------------------------------------------------------------------ */

export function assertDataRead(actor: Actor, channel: string): void {
  if (actor.capabilities.canReadData(channel)) return;
  throw new PermissionError(
    actor.agentId,
    'data:read',
    channel,
    `${actor.agentId} 无权读取频道 ${channel}（清单与 io 里都没有 data:read:${channel}）`,
  );
}

export function assertDataWrite(actor: Actor, channel: string): void {
  if (actor.capabilities.canWriteData(channel)) return;
  throw new PermissionError(
    actor.agentId,
    'data:write',
    channel,
    `${actor.agentId} 无权写入频道 ${channel}（清单与 io 里都没有 data:write:${channel}）`,
  );
}

export function assertAiCall(actor: Actor): void {
  if (actor.capabilities.canCallAi()) return;
  throw new PermissionError(
    actor.agentId,
    'ai:call',
    'ai',
    `${actor.agentId} 没有 ai:call 权限（清单里没声明，插件不能自己决定调模型）`,
  );
}

export function assertOutbox(actor: Actor, action: 'read' | 'write' | 'deliver', target: string): void {
  if (actor.capabilities.canOutbox(action)) return;
  throw new PermissionError(
    actor.agentId,
    `outbox:${action}`,
    target,
    `${actor.agentId} 没有 outbox:${action} 权限（目标 ${target}）`,
  );
}

/**
 * 读密钥的闸门。
 *
 * 与另外三条一样只在这里抛错，而且是**先判权限再查有没有这把钥匙**：
 * 顺序反过来的话，「没有权限」与「房主没配这个名字」会给出不同的错误，
 * 等于把「这个屋子里登记了哪些密钥」变成可以逐个试出来的信息。
 */
export function assertSecret(actor: Actor, name: string): void {
  if (actor.capabilities.canUseSecret(name)) return;
  throw new PermissionError(
    actor.agentId,
    'secret',
    name,
    `${actor.agentId} 无权读取密钥 ${name}（清单里没有 secret:${name}）`,
  );
}
