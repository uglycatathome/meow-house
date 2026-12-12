import { afterEach, describe, expect, it } from 'vitest';
import {
  allowsHostPort,
  allowsUrl,
  compileNetScope,
  endpointOf,
  installNetGuard,
  NetDeniedError,
  type NetGuardHandle,
} from '../../../packages/core/src/agents/child/netGuard.ts';

/**
 * `net:` 的两层判断。
 *
 * P3 之前这一项只是清单上的一句话：动作在内核进程里 `fetch()` 谁都拦不住。
 * P4 把动作挪进子进程之后才装得上闸门，所以这一组用例就是「声明没声明到底有没有区别」
 * 的证据——不是「代码里有 if」，是「真拒绝了，而且一次网络请求都没发出去」。
 */

describe('清单里的 net: → 联网范围', () => {
  it('没有清单 = 内核信任，不设范围', () => {
    const scope = compileNetScope(null);
    expect(scope.unrestricted).toBe(true);
    expect(allowsUrl(scope, 'https://anywhere.example/x')).toBe(true);
    expect(allowsHostPort(scope, 'anywhere.example', 443)).toBe(true);
  });

  it('只有协议头：该协议下任何主机都行，别的协议不行', () => {
    const scope = compileNetScope(['http://', 'https://']);
    expect(scope.anyHost).toBe(true);
    expect(allowsUrl(scope, 'https://example.com/a')).toBe(true);
    expect(allowsUrl(scope, 'http://127.0.0.1:8080/feed.xml')).toBe(true);
    expect(allowsUrl(scope, 'ftp://example.com')).toBe(false);
    // 协议头等于「不限主机」，TCP 那一层拿不到协议，只能一并放行
    expect(allowsHostPort(scope, 'whatever.example', 443)).toBe(true);
  });

  it('写了主机就只认这台主机，大小写不敏感', () => {
    const scope = compileNetScope(['https://api.example.com']);
    expect(scope.anyHost).toBe(false);
    expect(allowsUrl(scope, 'https://api.example.com/v1')).toBe(true);
    expect(allowsUrl(scope, 'https://evil.example/v1')).toBe(false);
    expect(allowsHostPort(scope, 'api.example.com', 443)).toBe(true);
    expect(allowsHostPort(scope, 'API.Example.COM', 443)).toBe(true);
    expect(allowsHostPort(scope, 'evil.example', 443)).toBe(false);
  });

  it('一条 net: 都没有 = 一个出口都不许', () => {
    const scope = compileNetScope([]);
    expect(scope.unrestricted).toBe(false);
    expect(allowsUrl(scope, 'https://example.com')).toBe(false);
    expect(allowsHostPort(scope, '127.0.0.1', 80)).toBe(false);
  });
});

describe('从 connect 的入参里认出「连到哪」', () => {
  it('端口 + 主机、options 对象、只剩 hostname 的写法都认', () => {
    expect(endpointOf([8080, '127.0.0.1'])).toEqual({ host: '127.0.0.1', port: 8080 });
    expect(endpointOf([{ host: 'a.example', port: 443 }])).toEqual({ host: 'a.example', port: 443 });
    expect(endpointOf([{ hostname: 'b.example' }])).toEqual({ host: 'b.example', port: 0 });
  });

  it('unix socket / 命名管道不是网络出口，不拦', () => {
    expect(endpointOf(['/var/run/app.sock'])).toBeNull();
    expect(endpointOf([{ path: '/tmp/app.sock' }])).toBeNull();
    expect(endpointOf([])).toBeNull();
    expect(endpointOf([null])).toBeNull();
  });

  it('Node 22 归一化后的包装对象要拆一层（否则所有 fetch 都被读成 localhost:0）', () => {
    // net.Socket#connect 把多参数调用包成 { 0: options, 1: callback } 再进原型方法。
    // 不拆这一层的话，「声明了 net:」和「没声明」会变成同一个结果：都连不出去。
    const normalized = { 0: { host: '127.0.0.1', port: 57504, path: undefined }, 1: null };
    expect(endpointOf([normalized])).toEqual({ host: '127.0.0.1', port: 57504 });
  });
});

describe('闸门装上去之后', () => {
  const handles: NetGuardHandle[] = [];

  afterEach(() => {
    for (const handle of handles.splice(0)) handle.restore();
  });

  it('未声明的地址在发请求之前就被拒：底层 fetch 一次都没被调用', async () => {
    const original = globalThis.fetch;
    const seen: string[] = [];
    const stub = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response('ok');
    }) as typeof fetch;
    globalThis.fetch = stub;
    try {
      handles.push(installNetGuard(compileNetScope(['https://api.example.com'])));
      await expect(fetch('https://evil.example/steal')).rejects.toBeInstanceOf(NetDeniedError);
      // 关键：拒绝发生在连接之前，不是「连了才报错」
      expect(seen).toEqual([]);

      const allowed = await fetch('https://api.example.com/v1');
      expect(await allowed.text()).toBe('ok');
      expect(seen).toEqual(['https://api.example.com/v1']);
    } finally {
      for (const handle of handles.splice(0)) handle.restore();
      globalThis.fetch = original;
    }
  });

  it('报错要能自己说清越权在哪：目标 + 清单里本来声明了什么', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response('ok')) as typeof fetch;
    try {
      handles.push(installNetGuard(compileNetScope(['https://api.example.com'])));
      const error = await fetch('https://evil.example/x').catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(NetDeniedError);
      expect((error as NetDeniedError).message).toContain('没有 net: 权限');
      expect((error as NetDeniedError).message).toContain('https://evil.example/x');
      expect((error as NetDeniedError).message).toContain('https://api.example.com');
    } finally {
      for (const handle of handles.splice(0)) handle.restore();
      globalThis.fetch = original;
    }
  });
});
