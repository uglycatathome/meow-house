import type { CatMeta, CatState, DataRecord, RoomId } from './types';

export interface Me {
  username: string;
  role: 'admin' | 'member';
  display_name: string;
}

export interface AgentSummary {
  id: string;
  cat: CatMeta;
  roleName: string;
  runtime: { state: CatState; room: RoomId; lastRunAt: string | null; consecutiveFailures: number };
  lastRun: {
    runId: string;
    status: string;
    trigger: string;
    started_at: string;
    finished_at: string;
    summary: string;
    chain: string[];
    depth: number;
    parentRunId: string | null;
  } | null;
  meta?: unknown;
  prompt?: string;
  code?: string;
  memory?: string;
}

export interface ActionMetaView {
  id: string;
  name: string;
  description?: string;
  room: string;
  params: Array<{ key: string; label: string; type: string; required?: boolean; default?: unknown; options?: string[] }>;
  io: { read: string[]; write: string[] };
  ai: unknown;
  onError: 'stop' | 'continue';
  script: string | null;
  prompt: string | null;
  usage: { referenced: number; copied: number };
}

export interface AgentActionView {
  id: string;
  name?: string;
  mode: 'reference' | 'copy';
  params?: Record<string, unknown>;
  room?: RoomId;
  hasPrompt?: boolean;
  hasScript?: boolean;
  prompt?: string;
  copyHasUpdate?: boolean;
}

export interface ResolvedActionView {
  id: string;
  name: string;
  room: RoomId;
  io: { read: string[]; write: string[] };
  params: Record<string, unknown>;
}

export interface AgentSummaryV3 extends AgentSummary {
  actions?: AgentActionView[];
  capabilities?: unknown;
  resolved?: ResolvedActionView[];
  copyState?: Array<{ id: string; hasUpdate: boolean }>;
}

export interface ChangeRecordView {
  schema: 1;
  id: string;
  actor: string;
  target: string;
  scope: 'agent' | 'shared';
  source: 'auto' | 'butler';
  status: 'proposed' | 'applied' | 'rejected' | 'failed' | 'rolled-back';
  created_at: string;
  reason: string;
  files: Array<{ path: string; before_hash: string; after_hash: string }>;
  reviewed_by: string | null;
  reviewed_at: string | null;
  note: string | null;
  verification: { run_id: string | null; status: string | null; at: string | null };
}

export interface ChangeDetailView {
  change: ChangeRecordView;
  contents: Array<{ path: string; before: string; after: string }>;
  impacted?: Array<{ agentId: string; mode: string }>;
}

export interface PositionView {
  as_of: string;
  regime: 'bull' | 'bear';
  regime_label: string;
  temperature: number;
  zone: 'cold' | 'normal' | 'hot';
  zone_label: string;
  equity: number;
  dividend: number;
  bond: number;
  previous_as_of: string;
  previous_equity: number;
  change_pp: number;
  drivers: Array<{ code: string; label: string }>;
  model_version: string;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  // 无 body 的请求不要带 JSON content-type，否则 Fastify 会以空 JSON 体拒绝。
  if (init?.body != null && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers,
  });
  if (!response.ok) {
    let detail = '';
    try {
      const data = (await response.json()) as { error?: string; message?: string };
      detail = data.error ?? data.message ?? '';
    } catch {
      // 非 JSON 错误体，仅保留状态码
    }
    throw new Error(detail ? `${detail}（HTTP ${response.status}）` : `HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

export const api = {
  me: () => request<Me>('/api/auth/me'),
  login: (username: string, password: string) =>
    request<Me>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  agents: () => request<{ agents: AgentSummaryV3[] }>('/api/agents'),
  agent: (id: string) => request<AgentSummaryV3>(`/api/agents/${encodeURIComponent(id)}`),
  run: (id: string) => request<{ queued: boolean }>(`/api/agents/${encodeURIComponent(id)}/run`, { method: 'POST' }),
  data: (zone: string, channel?: string) =>
    request<{ records: DataRecord[] }>(
      `/api/data?zone=${zone}${channel ? `&channel=${encodeURIComponent(channel)}` : ''}`,
    ),
  investPosition: () =>
    request<{ ok: boolean; body: string; position: PositionView; age_days: number }>(
      '/api/invest/position',
    ),
};

export const adminApi = {
  actions: () => request<{ actions: ActionMetaView[]; errors: Array<{ id: string; error: string }> }>('/api/actions'),
  createAction: (payload: unknown) => request<{ id: string }>('/api/actions', { method: 'POST', body: JSON.stringify(payload) }),
  updateAction: (id: string, payload: unknown) => request<{ ok: boolean }>(`/api/actions/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  createAgent: (payload: unknown) => request<{ id: string; io: unknown }>('/api/agents', { method: 'POST', body: JSON.stringify(payload) }),
  setMode: (agentId: string, actionId: string, mode: 'reference' | 'copy') =>
    request<{ ok: boolean }>(`/api/agents/${agentId}/actions/${actionId}/mode`, { method: 'PUT', body: JSON.stringify({ mode }) }),
  syncAction: (agentId: string, actionId: string, mode: 'reference' | 'copy') =>
    request<{ ok: boolean }>(`/api/agents/${agentId}/actions/${actionId}/sync`, { method: 'POST', body: JSON.stringify({ mode }) }),
  setPrompt: (agentId: string, actionId: string, content: string) =>
    request<{ ok: boolean }>(`/api/agents/${agentId}/actions/${actionId}/prompt`, { method: 'PUT', body: JSON.stringify({ content }) }),
  config: (kind: string) => request<Record<string, unknown>>(`/api/config/${kind}`),
  saveConfig: (kind: string, payload: unknown) =>
    request<{ ok: boolean }>(`/api/config/${kind}`, { method: 'PUT', body: JSON.stringify(payload) }),
  history: (kind: string) => request<{ files: string[] }>(`/api/config/history/${kind}`),
  restore: (kind: string, file: string) => request<{ ok: boolean }>('/api/config/restore', { method: 'POST', body: JSON.stringify({ kind, file }) }),
  testProvider: (providerId: string) => request<{ ok: boolean; status: number }>('/api/config/test/provider', { method: 'POST', body: JSON.stringify({ providerId }) }),
  testSource: (url: string) => request<{ ok: boolean; status: number; items: number }>('/api/config/test/source', { method: 'POST', body: JSON.stringify({ url }) }),
  deliverers: () =>
    request<{
      deliverers: Array<{
        id: string;
        type: string;
        enabled: boolean;
        configured: boolean;
        masked: string;
        plugin?: string;
        options?: Record<string, unknown>;
      }>;
      plugins: Array<{
        id: string;
        name: string;
        version: string;
        requiresTarget: boolean;
        permissions: string[];
      }>;
      pluginErrors: Array<{ id: string; error: string }>;
    }>('/api/config/deliverers'),
  saveDeliverers: (deliverers: unknown[]) =>
    request<{ ok: boolean }>('/api/config/deliverers', { method: 'PUT', body: JSON.stringify({ deliverers }) }),
  testDeliverer: (id: string, target: string) =>
    request<{ ok: boolean }>('/api/config/test/deliverer', { method: 'POST', body: JSON.stringify({ id, target }) }),
  /** 插件用 `secret:<名字>` 读的那一本；只回掩码，明文不回面板。 */
  secrets: () =>
    request<{ secrets: Array<{ name: string; note: string; masked: string; configured: boolean }> }>(
      '/api/config/secrets',
    ),
  saveSecrets: (secrets: Array<{ name: string; value?: string; note?: string }>) =>
    request<{ ok: boolean }>('/api/config/secrets', { method: 'PUT', body: JSON.stringify({ secrets }) }),
  users: () => request<Array<{ username: string; display_name: string; role: string; status: string }>>('/api/users'),
  createUser: (payload: unknown) => request<{ username: string }>('/api/users', { method: 'POST', body: JSON.stringify(payload) }),
  updateUser: (username: string, payload: unknown) =>
    request<{ username: string }>(`/api/users/${username}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: boolean }>('/api/auth/password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) }),
  changes: (query: { scope?: string; status?: string; target?: string; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (query.status) params.set('status', query.status);
    if (query.target) params.set('target', query.target);
    if (query.scope) params.set('scope', query.scope);
    if (query.limit) params.set('limit', String(query.limit));
    const suffix = params.toString();
    return request<{ changes: ChangeRecordView[] }>(`/api/admin/changes${suffix ? `?${suffix}` : ''}`);
  },
  change: (id: string) => request<ChangeDetailView>(`/api/admin/changes/${encodeURIComponent(id)}`),
  approveChange: (id: string) =>
    request<{ change: ChangeRecordView }>(`/api/admin/changes/${encodeURIComponent(id)}/approve`, { method: 'POST' }),
  rejectChange: (id: string, note: string) =>
    request<{ change: ChangeRecordView }>(`/api/admin/changes/${encodeURIComponent(id)}/reject`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    }),
  rollbackChange: (id: string) =>
    request<{ change: ChangeRecordView }>(`/api/admin/changes/${encodeURIComponent(id)}/rollback`, { method: 'POST' }),
};

export interface SubscriptionView {
  username: string;
  enabled: boolean;
  channels: string[];
  profile: string;
  deliverer: string;
  target: string;
  maxItemsPerChannel: number;
  maxItemsTotal: number;
  lastDelivery?: { id: string; status: string; at: string; error?: string | null } | null;
}

export const subscriptionApi = {
  options: () =>
    request<{
      channels: Array<{ id: string; title: string; description?: string; sendAt?: string }>;
      deliverers: Array<{ id: string; type: string; requiresTarget: boolean }>;
      subscription: SubscriptionView | null;
    }>('/api/subscription-options'),
  me: () => request<SubscriptionView | null>('/api/subscriptions/me'),
  save: (payload: unknown) =>
    request<{ ok: boolean }>('/api/subscriptions/me', { method: 'PUT', body: JSON.stringify(payload) }),
};
