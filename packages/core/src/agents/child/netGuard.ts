import net from 'node:net';

/**
 * `net:` 权限的真闸门。
 *
 * P3 之前 `net:` 只是**清单上的一句意图**：动作在内核进程里跑，`import` 完就能
 * `fetch()`，声明与不声明跑起来一模一样。P4 把动作挪进子进程之后才有地方装闸门，
 * 而闸门装在这里，两条通道都堵：
 *
 * 1. **`fetch()`** —— 插件作者唯一被推荐的联网 API，入口直接换掉；
 * 2. **TCP 连接本身** —— 绕过 fetch 的写法（`node:http` / `node:tls` / WebSocket /
 *    任何第三方 HTTP 客户端）最后都要落到 `net.Socket.prototype.connect`，
 *    在这里按主机名拦。
 *
 * 为什么不在打包时拦：那样「改清单」和「能跑」会绑在一起，插件作者本地跑不通、
 * 内核这边看不出差别；运行时拦才能给出和权限口径一致的那句话。
 *
 * **这不是安全沙箱**，是一道权限闸门：可信的插件作者按声明用网，越权时得到一条
 * 明确报错而不是「悄悄连出去了」。真要防恶意代码得靠容器与系统调用过滤，不在本期。
 *
 * ## 明确没覆盖的三处（别把「拦得住」理解成「跑不出去」）
 *
 * 1. **UDP**（`node:dgram`）：闸门只包了 TCP 的收敛点；
 * 2. **文件系统**：子进程和目标同用户，`import 'node:fs'` 照样能读 `data/`——
 *    `data:` 权限对「走 ctx 的插件」是真闸门，对「自己读盘的插件」只是声明；
 * 3. **`node:child_process`**：插件可以自己再起进程。
 * 这三条与 P3 的处境相同，P4 解决的是`崩溃隔离 / 内存计量 / 超时真杀`，
 * 不是「把插件关进笼子」。
 */

export class NetDeniedError extends Error {
  readonly code = 'net-denied';

  constructor(
    readonly target: string,
    readonly scope: readonly string[],
  ) {
    super(
      `没有 net: 权限：动作尝试访问 ${target}（清单里只声明了 ${
        scope.length > 0 ? scope.join(' / ') : '（空）'
      }）`,
    );
    this.name = 'NetDeniedError';
  }
}

export interface NetScope {
  /** 无清单、内核信任的插件：不装闸门。 */
  unrestricted: boolean;
  /** 清单里 `net:` 后面的前缀串，顺序照清单。 */
  prefixes: string[];
  /** 从前缀里解析出来的主机名（小写），只用于 TCP 那一层的判断。 */
  hosts: string[];
  /**
   * 前缀里只要有一个是「只有协议、没有主机」（`https://` 这种），
   * 就等于「这个协议下的任何主机都允许」，TCP 层无从判断协议，一律放行。
   */
  anyHost: boolean;
}

/**
 * `prefixes` = `null` 表示没清单（可信）；`[]` 表示声明了 net 但一条都不给
 * （实际不会出现，留着是为了让「解析失败」也走拒绝而不是放行）。
 */
export function compileNetScope(prefixes: string[] | null): NetScope {
  if (prefixes === null) {
    return { unrestricted: true, prefixes: [], hosts: [], anyHost: true };
  }
  const clean = prefixes.map((prefix) => prefix.trim()).filter((prefix) => prefix.length > 0);
  const hosts: string[] = [];
  let anyHost = false;
  for (const prefix of clean) {
    const host = hostOf(prefix);
    if (host) hosts.push(host);
    else anyHost = true;
  }
  return { unrestricted: false, prefixes: clean, hosts: [...new Set(hosts)], anyHost };
}

function hostOf(prefix: string): string {
  try {
    return new URL(prefix).hostname.toLowerCase();
  } catch {
    // `https://` 这种解析不出主机（它本来就只是协议头）
    return '';
  }
}

/** URL 这一层照清单前缀逐字比：`net:https://api.example.com` 只认这个开头。 */
export function allowsUrl(scope: NetScope, url: string): boolean {
  if (scope.unrestricted) return true;
  return scope.prefixes.some((prefix) => url.startsWith(prefix));
}

/**
 * TCP 这一层只有主机名和端口，没有协议。口径：
 * - 无限制 → 放行；
 * - 有一个「协议头」前缀（`https://`）→ 放行（它本来就不限主机）；
 * - 否则逐主机名比对；端口不参与判断（`https://a.example` 允许的是这台主机，
 *   不是「只能连 443」——同一个主机换端口并不扩大信任面）。
 */
export function allowsHostPort(scope: NetScope, host: string, port: number): boolean {
  void port;
  if (scope.unrestricted) return true;
  if (scope.anyHost) return true;
  const target = host.toLowerCase();
  return scope.hosts.some((allowed) => allowed === target);
}

/** 从 `Socket#connect(...args)` 的入参里抠出「连到哪」。抠不出来（unix socket / 管道）就不管。 */
export function endpointOf(args: readonly unknown[]): { host: string; port: number } | null {
  const first = args[0];
  if (typeof first === 'number') {
    const host = typeof args[1] === 'string' && args[1] ? args[1] : 'localhost';
    return { host, port: first };
  }
  // 字符串 = unix socket 路径 / Windows 命名管道，不是网络出口
  if (typeof first === 'string') return null;
  if (!first || typeof first !== 'object') return null;
  const options = first as {
    0?: unknown;
    host?: unknown;
    hostname?: unknown;
    port?: unknown;
    path?: unknown;
  };
  /**
   * Node 22 的 `net.Socket#connect` 会把多参数调用先归一化成一个
   * 「类数组 + Symbol(normalizedArgs)」的包装对象再进原型方法：
   * `{0: 真正的 options, 1: callback}`。不拆这一层的话，所有 `fetch()` 都会被
   * 读成 `localhost:0` —— 于是「声明了 net 也连不出去」。
   * 这个 Symbol 是模块私有的，拿不到，只能按形状认。
   */
  if (options[0] && typeof options[0] === 'object') {
    return endpointOf([options[0]]);
  }
  if (typeof options.path === 'string' && options.path.length > 0) return null;
  const host =
    typeof options.host === 'string' && options.host
      ? options.host
      : typeof options.hostname === 'string' && options.hostname
        ? options.hostname
        : 'localhost';
  return { host, port: Number(options.port ?? 0) || 0 };
}

export interface NetGuardHandle {
  /** 撤销闸门（测试用；正常子进程里不需要）。 */
  restore(): void;
}

/**
 * 装闸门。必须在 `import()` 动作产物**之前**调用：动作目录里的模块级代码
 * （比如 rss-fetch 的 `setDefaultResultOrder`）会在 import 那一刻就跑。
 */
export function installNetGuard(
  scope: NetScope,
  onDenied?: (error: NetDeniedError) => void,
): NetGuardHandle {
  // 可信插件不装：多包一层只会让排障时多一层栈
  if (scope.unrestricted) return { restore: () => undefined };

  const deny = (error: NetDeniedError): never => {
    onDenied?.(error);
    throw error;
  };

  const originalFetch = globalThis.fetch;
  if (typeof originalFetch === 'function') {
    const guarded = function guardedFetch(
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> {
      const url = urlOf(input);
      if (!allowsUrl(scope, url)) {
        // 返回一个 rejected promise 而不是就地 throw：真 fetch 从不同步抛，
        // 插件里 `fetch(...).catch(...)` 这种写法必须照样能接住，否则「被拒」
        // 会变成一次更莫名其妙的崩溃
        const error = new NetDeniedError(url, scope.prefixes);
        onDenied?.(error);
        return Promise.reject(error);
      }
      return originalFetch.call(globalThis, input, init);
    };
    globalThis.fetch = guarded as typeof globalThis.fetch;
  }

  const socketProto = net.Socket.prototype as unknown as {
    connect: (...args: unknown[]) => unknown;
  };
  const originalConnect = socketProto.connect;
  socketProto.connect = function patchedConnect(this: unknown, ...args: unknown[]): unknown {
    const target = endpointOf(args);
    if (target && !allowsHostPort(scope, target.host, target.port)) {
      deny(new NetDeniedError(`${target.host}:${target.port}`, scope.prefixes));
    }
    return originalConnect.apply(this, args);
  };

  return {
    restore: () => {
      if (typeof originalFetch === 'function') globalThis.fetch = originalFetch;
      socketProto.connect = originalConnect;
    },
  };
}

function urlOf(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input === 'object' && typeof (input as { url?: unknown }).url === 'string') {
    return (input as { url: string }).url;
  }
  return String(input);
}
