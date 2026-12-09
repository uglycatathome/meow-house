import { PermissionSet } from './permissions.js';

export interface AiCallRequest {
  /** 模型用途标签，由内核映射到具体模型与配额 */
  purpose: string;
  prompt: string;
  /** 期望的 JSON 输出（P3 起由内核强校验） */
  json?: boolean;
  maxTokens?: number;
}

export interface AiCallResult {
  text: string;
  model: string;
  tokens: { in: number; out: number };
}

export interface HostClientOptions {
  /** 内核地址，插件进程里由宿主注入 */
  baseUrl: string;
  /** 一次性短期 token，只承载本插件的权限，不是 MEOW_SECRET */
  token: string;
  /** 测试注入用 */
  fetchImpl?: typeof fetch;
}

/**
 * 插件访问内核的唯一通道。**没有文件系统、没有环境变量、没有 MEOW_SECRET。**
 * 所有调用都在内核侧按 token 权限裁剪，越权返回 403 + 记录 internal.denied。
 */
export interface HostClient {
  readonly permissions: PermissionSet;
  data: {
    read(key: string): Promise<string | null>;
    write(key: string, body: string): Promise<void>;
  };
  ai: {
    call(request: AiCallRequest): Promise<AiCallResult>;
  };
  log(level: 'info' | 'warn' | 'error', message: string): Promise<void>;
}

export function createHostClient(
  permissions: readonly string[],
  options: HostClientOptions,
): HostClient {
  const base = options.baseUrl.replace(/\/+$/, '');
  const doFetch = options.fetchImpl ?? fetch;
  const permissionSet = new PermissionSet(permissions);

  const request = async (pathname: string, init: RequestInit): Promise<Response> => {
    const response = await doFetch(`${base}${pathname}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${options.token}`,
        ...(init.headers ?? {}),
      },
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`${pathname} 失败：${response.status} ${detail}`.trim());
    }
    return response;
  };

  return {
    permissions: permissionSet,
    data: {
      async read(key) {
        const response = await request(`/api/internal/data/${encodeURIComponent(key)}`, {
          method: 'GET',
        });
        const payload = (await response.json()) as { body: string | null };
        return payload.body;
      },
      async write(key, body) {
        await request(`/api/internal/data/${encodeURIComponent(key)}`, {
          method: 'PUT',
          body: JSON.stringify({ body }),
        });
      },
    },
    ai: {
      async call(payload) {
        const response = await request('/api/internal/ai', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        return (await response.json()) as AiCallResult;
      },
    },
    async log(level, message) {
      await request('/api/internal/log', {
        method: 'POST',
        body: JSON.stringify({ level, message }),
      });
    },
  };
}
