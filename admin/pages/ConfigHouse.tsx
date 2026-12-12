import { useEffect, useState } from 'react';
import type { Retention, Zone } from '../types';
import { adminApi } from '../api';
import ChangesCenter from '../components/ChangesCenter';

const inputStyle = {
  width: '100%',
  padding: '6px 8px',
  border: '1px solid var(--line-strong)',
  borderRadius: 2,
  background: 'var(--panel-deep)',
  color: 'var(--ink)',
  font: 'inherit',
} as const;

const fieldStyle = { display: 'grid', gap: 4, fontSize: 13 } as const;
const gridStyle = { display: 'grid', gap: 10 } as const;

const TABS = [
  ['providers', 'AI 接口'],
  ['sources', 'RSS 源'],
  ['channels', '频道'],
  ['deliverers', '发送渠道'],
  ['secrets', '插件密钥'],
  ['site', '站点'],
  ['accounts', '账号'],
  ['changes', '变更中心'],
] as const;

type Tab = (typeof TABS)[number][0];

interface ProviderRow {
  id: string;
  base_url: string;
  default_model: string;
  enabled: boolean;
  limits: { rpm: number; timeoutSec: number };
  apiKeyMasked?: string;
  api_key: string;
}

interface SourceRow {
  id: string;
  type: 'rss' | 'atom' | 'jsonapi';
  url: string;
  channel: string;
  enabled: boolean;
  interval?: string;
  tags: string[];
  options: Record<string, unknown>;
}

interface ChannelRow {
  id: string;
  title: string;
  description?: string;
  zone: Zone;
  retention: Retention;
  subscribable?: boolean;
}

interface SiteRow {
  site: { name: string; timezone: string; locale: string };
  runtime: { maxConcurrentAgents: number; defaultTimeoutSec: number; aiMonthlyBudgetUsd: number };
  /** daily：Asia/Shanghai 的本地时:分，日报只在这一个时刻送达（没有兜底班次）。
   *  weekly：0=周日 … 6=周六，hour 为整点。 */
  delivery: {
    daily?: { hour: number; minute: number };
    weekly: { weekday: number; hour: number };
  };
  /** 记账口径（老账房面板读它）。面板没有编辑入口，但保存时必须原样带回去——
   *  后端是整份覆盖写 site.md，不带就等于把它重置成默认值。 */
  ops?: { serverMonthlyCostCny: number; serverNote: string };
}

interface UserRow {
  username: string;
  display_name: string;
  role: string;
  status: string;
}

type DelivererType = 'smtp' | 'serverchan' | 'webhook' | 'plugin';

interface DelivererRow {
  id: string;
  type: DelivererType;
  enabled: boolean;
  masked?: string;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  from: string;
  pass: string; // 留空表示保留
  sendkey: string; // 留空表示保留
  baseUrl: string; // 留空使用默认接口
  url: string; // 留空表示保留
  format: 'markdown' | 'json';
  /** type=plugin：投递器插件的清单 id */
  plugin: string;
  /** type=plugin：非密钥配置（JSON 文本，保存时解析） */
  optionsText: string;
}

function toDelivererRow(item: {
  id: string;
  type: string;
  enabled: boolean;
  masked: string;
  plugin?: string;
  options?: Record<string, unknown>;
}): DelivererRow {
  const options = item.options ?? {};
  return {
    id: item.id,
    type: item.type as DelivererType,
    enabled: item.enabled,
    masked: item.masked,
    host: String(options.host ?? ''),
    port: Number(options.port ?? 465),
    secure: Boolean(options.secure ?? true),
    user: String(options.user ?? ''),
    from: String(options.from ?? ''),
    pass: '',
    sendkey: '',
    baseUrl: String(options.baseUrl ?? ''),
    url: '',
    format: String(options.format ?? 'markdown') as 'markdown' | 'json',
    plugin: String(item.plugin ?? ''),
    optionsText: item.type === 'plugin' ? JSON.stringify(options, null, 2) : '{}',
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败';
}

/**
 * 一把命名密钥：面板只编辑「名字 / 备注 / 明文输入」，掩码由后端回。
 * `value` 留空表示沿用旧密文——面板从不回显明文，改备注时不该被迫重抄一遍钥匙。
 */
interface SecretRow {
  name: string;
  note: string;
  value: string;
  masked?: string;
  configured?: boolean;
}

function toSecretRow(item: {
  name: string;
  note: string;
  masked: string;
  configured: boolean;
}): SecretRow {
  return { name: item.name, note: item.note, value: '', masked: item.masked, configured: item.configured };
}

export default function ConfigHouse() {
  const [tab, setTab] = useState<Tab>('providers');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [providers, setProviders] = useState<ProviderRow[]>([]);
  const [sources, setSources] = useState<SourceRow[]>([]);
  const [channels, setChannels] = useState<ChannelRow[]>([]);
  const [site, setSite] = useState<SiteRow | null>(null);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [deliverers, setDeliverers] = useState<DelivererRow[]>([]);
  /** 已安装的投递器插件（下拉选项）；坏清单在 pluginErrors 里 */
  const [delivererPlugins, setDelivererPlugins] = useState<
    Array<{ id: string; name: string; version: string; requiresTarget: boolean }>
  >([]);
  /** 清单坏掉的投递器：渠道配置可能指向它，这里要把原因摆出来 */
  const [delivererErrors, setDelivererErrors] = useState<Array<{ id: string; error: string }>>([]);
  const [secrets, setSecrets] = useState<SecretRow[]>([]);
  const [testTargets, setTestTargets] = useState<Record<string, string>>({});

  const [createUser, setCreateUser] = useState({ username: '', display_name: '', password: '' });
  const [resetPasswords, setResetPasswords] = useState<Record<string, string>>({});
  const [passwordForm, setPasswordForm] = useState({ currentPassword: '', newPassword: '' });

  useEffect(() => {
    setError('');
    setNotice('');
    setLoading(true);
    const load = async () => {
      try {
        if (tab === 'providers') {
          const data = (await adminApi.config('providers')) as { providers: Array<Omit<ProviderRow, 'api_key'>> };
          setProviders(data.providers.map((provider) => ({ ...provider, api_key: '' })));
        } else if (tab === 'sources') {
          const data = (await adminApi.config('sources')) as { sources: SourceRow[] };
          setSources(data.sources);
        } else if (tab === 'channels') {
          const data = (await adminApi.config('channels')) as { channels: ChannelRow[] };
          setChannels(data.channels);
        } else if (tab === 'site') {
          setSite((await adminApi.config('site')) as unknown as SiteRow);
        } else if (tab === 'deliverers') {
          const data = await adminApi.deliverers();
          setDeliverers(data.deliverers.map(toDelivererRow));
          setDelivererPlugins(data.plugins);
          setDelivererErrors(data.pluginErrors);
        } else if (tab === 'secrets') {
          const data = await adminApi.secrets();
          setSecrets(data.secrets.map(toSecretRow));
        } else if (tab === 'accounts') {
          setUsers(await adminApi.users());
        }
      } catch (loadError) {
        setError(messageOf(loadError));
      } finally {
        setLoading(false);
      }
    };
    void load();
  }, [tab]);

  const run = async (job: () => Promise<void>, success: string) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await job();
      if (success) setNotice(success);
    } catch (runError) {
      setError(messageOf(runError));
    } finally {
      setBusy(false);
    }
  };

  const reloadProviders = async () => {
    const data = (await adminApi.config('providers')) as { providers: Array<Omit<ProviderRow, 'api_key'>> };
    setProviders(data.providers.map((provider) => ({ ...provider, api_key: '' })));
  };

  const reloadUsers = async () => setUsers(await adminApi.users());

  const updateProvider = (index: number, patch: Partial<ProviderRow>) => {
    setProviders((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const updateSource = (index: number, patch: Partial<SourceRow>) => {
    setSources((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const updateChannel = (index: number, patch: Partial<ChannelRow>) => {
    setChannels((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const updateSite = (patch: Partial<SiteRow>) => {
    setSite((current) => (current ? { ...current, ...patch } : current));
  };

  const updateSecret = (index: number, patch: Partial<SecretRow>) => {
    setSecrets((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  /** 改投递时刻时把另一半原样带上：后端按整个 delivery 对象保存，
   *  只传 daily 会把 weekly 冲回默认值（反之亦然）。 */
  const updateDelivery = (patch: Partial<SiteRow['delivery']>) => {
    if (!site) return;
    updateSite({
      delivery: {
        daily: patch.daily ?? site.delivery?.daily ?? { hour: 8, minute: 0 },
        weekly: patch.weekly ?? site.delivery?.weekly ?? { weekday: 6, hour: 10 },
      },
    });
  };

  const saveProviders = () =>
    run(async () => {
      await adminApi.saveConfig('providers', {
        providers: providers.map((provider) => ({
          id: provider.id,
          base_url: provider.base_url,
          default_model: provider.default_model,
          enabled: provider.enabled,
          limits: provider.limits,
          ...(provider.api_key ? { api_key: provider.api_key } : {}),
        })),
      });
      await reloadProviders();
    }, 'AI 接口已保存');

  const testProvider = (provider: ProviderRow) =>
    run(async () => {
      if (!provider.id) throw new Error('请先填写 provider id 并保存');
      const result = await adminApi.testProvider(provider.id);
      setNotice(`连接测试：HTTP ${result.status}${result.ok ? '，成功' : '，失败'}`);
    }, '');

  const saveSources = () =>
    run(async () => {
      await adminApi.saveConfig('sources', { sources });
    }, 'RSS 源已保存');

  const testSource = (source: SourceRow) =>
    run(async () => {
      if (!source.url) throw new Error('请先填写源地址');
      const result = await adminApi.testSource(source.url);
      setNotice(`抓取测试：HTTP ${result.status}，解析 ${result.items} 条`);
    }, '');

  const saveChannels = () =>
    run(async () => {
      await adminApi.saveConfig('channels', { channels });
    }, '频道已保存');

  const updateDeliverer = (index: number, patch: Partial<DelivererRow>) => {
    setDeliverers((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const addDeliverer = () =>
    setDeliverers((current) => [
      ...current,
      {
        id: '',
        type: 'smtp',
        enabled: true,
        host: '',
        port: 465,
        secure: true,
        user: '',
        from: '',
        pass: '',
        sendkey: '',
        baseUrl: '',
        url: '',
        format: 'markdown',
        plugin: '',
        optionsText: '{}',
      },
    ]);

  const saveDeliverers = () =>
    run(async () => {
      await adminApi.saveDeliverers(
        deliverers.map((row) => {
          if (row.type === 'plugin') {
            let options: Record<string, string> = {};
            const text = row.optionsText.trim();
            if (text) {
              let parsed: unknown;
              try {
                parsed = JSON.parse(text);
              } catch {
                throw new Error(`渠道 ${row.id} 的 options 不是合法 JSON`);
              }
              if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                throw new Error(`渠道 ${row.id} 的 options 必须是对象`);
              }
              options = Object.fromEntries(
                Object.entries(parsed as Record<string, unknown>).map(([key, value]) => [key, String(value)]),
              );
            }
            return {
              id: row.id,
              type: 'plugin',
              enabled: row.enabled,
              plugin: row.plugin,
              options,
            };
          }
          if (row.type === 'smtp') {
            return {
              id: row.id,
              type: 'smtp',
              enabled: row.enabled,
              host: row.host,
              port: row.port,
              secure: row.secure,
              user: row.user,
              ...(row.from ? { from: row.from } : {}),
              ...(row.pass ? { pass: row.pass } : {}),
            };
          }
          if (row.type === 'serverchan') {
            return {
              id: row.id,
              type: 'serverchan',
              enabled: row.enabled,
              baseUrl: row.baseUrl,
              ...(row.sendkey ? { sendkey: row.sendkey } : {}),
            };
          }
          return {
            id: row.id,
            type: 'webhook',
            enabled: row.enabled,
            format: row.format,
            ...(row.url ? { url: row.url } : {}),
          };
        }),
      );
      const data = await adminApi.deliverers();
      // 保存成功后清空密钥输入并保留后端返回的掩码/选项
      setDeliverers(data.deliverers.map(toDelivererRow));
      setDelivererPlugins(data.plugins);
      setDelivererErrors(data.pluginErrors);
    }, '发送渠道已保存');

  const testDeliverer = (row: DelivererRow) =>
    run(async () => {
      if (!row.id) throw new Error('请先填写渠道 id 并保存');
      const target = testTargets[row.id] ?? '';
      const plugin = delivererPlugins.find((item) => item.id === row.plugin);
      // `requiresTarget: false` 的渠道自带收件人：测试时地址可以留空
      const optionalTarget = row.type === 'plugin' && plugin !== undefined && !plugin.requiresTarget;
      if (!target && !optionalTarget) throw new Error('请填写测试目标');
      await adminApi.testDeliverer(row.id, target);
      setNotice('测试消息已发送');
    }, '');

  const addSecret = () =>
    setSecrets((current) => [...current, { name: '', note: '', value: '' }]);

  const saveSecrets = () =>
    run(async () => {
      await adminApi.saveSecrets(
        secrets.map((row) => ({
          name: row.name.trim(),
          note: row.note,
          // 空串不传：后端按「沿用旧密文」处理，改备注不会把钥匙冲掉
          ...(row.value ? { value: row.value } : {}),
        })),
      );
      const data = await adminApi.secrets();
      // 保存后清空明文输入，只留掩码——面板不该在内存里留着钥匙
      setSecrets(data.secrets.map(toSecretRow));
    }, '密钥已保存');

  const saveSite = () =>
    run(async () => {
      if (!site) throw new Error('站点配置尚未加载');
      await adminApi.saveConfig('site', {
        schema: 1,
        kind: 'site',
        site: site.site,
        runtime: site.runtime,
        delivery: site.delivery,
        // 整份覆盖写：ops 面板不编辑，但得原样带回去，否则月租记账会被重置
        ...(site.ops ? { ops: site.ops } : {}),
      });
    }, '站点配置已保存');

  const submitCreateUser = () =>
    run(async () => {
      await adminApi.createUser({ ...createUser, role: 'member' });
      setCreateUser({ username: '', display_name: '', password: '' });
      await reloadUsers();
    }, '成员已创建');

  const resetPassword = (user: UserRow) =>
    run(async () => {
      const password = resetPasswords[user.username] ?? '';
      if (password.length < 8) throw new Error('新密码至少 8 位');
      await adminApi.updateUser(user.username, { password });
      setResetPasswords((current) => ({ ...current, [user.username]: '' }));
      await reloadUsers();
    }, '密码已重置');

  const toggleUser = (user: UserRow) =>
    run(async () => {
      await adminApi.updateUser(user.username, { status: user.status === 'active' ? 'disabled' : 'active' });
      await reloadUsers();
    }, user.status === 'active' ? '账号已禁用' : '账号已启用');

  const submitPassword = () =>
    run(async () => {
      if (passwordForm.newPassword.length < 8) throw new Error('新密码至少 8 位');
      await adminApi.changePassword(passwordForm.currentPassword, passwordForm.newPassword);
      setPasswordForm({ currentPassword: '', newPassword: '' });
    }, '密码已修改');

  return (
    <div className="data-grid">
      <div className="data-tabs">
        <strong style={{ alignSelf: 'center' }}>配置屋</strong>
        {TABS.map(([key, label]) => (
          <button key={key} className={tab === key ? 'active' : ''} onClick={() => setTab(key)}>
            {label}
          </button>
        ))}
      </div>

      {loading && <p className="muted">加载中…</p>}
      {error && <p className="error">{error}</p>}
      {notice && <p className="muted">{notice}</p>}

      {tab === 'providers' && !loading && (
        <>
          <div className="action-buttons">
            <button
              disabled={busy}
              onClick={() =>
                setProviders((current) => [
                  ...current,
                  {
                    id: '',
                    base_url: '',
                    default_model: '',
                    enabled: true,
                    limits: { rpm: 60, timeoutSec: 120 },
                    api_key: '',
                  },
                ])
              }
            >
              新增服务商
            </button>
            <button disabled={busy} onClick={() => void saveProviders()}>
              保存 AI 接口
            </button>
          </div>

          {providers.map((provider, index) => (
            <div key={`${provider.id}-${index}`} className="action-card">
              <div className="action-head">
                <strong>{provider.id || '新服务商'}</strong>
                {provider.apiKeyMasked && <span className="room-chip">密钥 {provider.apiKeyMasked}</span>}
                <label style={{ display: 'flex', gap: 4, fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={provider.enabled}
                    onChange={(event) => updateProvider(index, { enabled: event.target.checked })}
                  />
                  启用
                </label>
              </div>
              <div style={gridStyle}>
                <label style={fieldStyle}>
                  id
                  <input
                    style={inputStyle}
                    value={provider.id}
                    onChange={(event) => updateProvider(index, { id: event.target.value })}
                  />
                </label>
                <label style={fieldStyle}>
                  base_url
                  <input
                    style={inputStyle}
                    value={provider.base_url}
                    onChange={(event) => updateProvider(index, { base_url: event.target.value })}
                  />
                </label>
                <label style={fieldStyle}>
                  default_model
                  <input
                    style={inputStyle}
                    value={provider.default_model}
                    onChange={(event) => updateProvider(index, { default_model: event.target.value })}
                  />
                </label>
                <label style={fieldStyle}>
                  api_key（留空表示不修改）
                  <input
                    style={inputStyle}
                    type="password"
                    value={provider.api_key}
                    placeholder="留空保持原密钥"
                    onChange={(event) => updateProvider(index, { api_key: event.target.value })}
                  />
                </label>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <label style={fieldStyle}>
                    rpm
                    <input
                      style={inputStyle}
                      type="number"
                      value={provider.limits.rpm}
                      onChange={(event) =>
                        updateProvider(index, {
                          limits: { ...provider.limits, rpm: Number(event.target.value) },
                        })
                      }
                    />
                  </label>
                  <label style={fieldStyle}>
                    timeoutSec
                    <input
                      style={inputStyle}
                      type="number"
                      value={provider.limits.timeoutSec}
                      onChange={(event) =>
                        updateProvider(index, {
                          limits: { ...provider.limits, timeoutSec: Number(event.target.value) },
                        })
                      }
                    />
                  </label>
                </div>
              </div>
              <div className="action-buttons">
                <button disabled={busy} onClick={() => void testProvider(provider)}>
                  测试连接
                </button>
              </div>
            </div>
          ))}
        </>
      )}

      {tab === 'sources' && !loading && (
        <>
          <div className="action-buttons">
            <button
              disabled={busy}
              onClick={() =>
                setSources((current) => [
                  ...current,
                  { id: '', type: 'rss', url: '', channel: '', enabled: true, tags: [], options: {} },
                ])
              }
            >
              新增 RSS 源
            </button>
            <button disabled={busy} onClick={() => void saveSources()}>
              保存 RSS 源
            </button>
          </div>

          {sources.length === 0 && <p className="muted">还没有 RSS 源。</p>}

          {sources.map((source, index) => (
            <div key={`${source.id}-${index}`} className="action-card">
              <div className="action-head">
                <strong>{source.id || '新源'}</strong>
                <label style={{ display: 'flex', gap: 4, fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={source.enabled}
                    onChange={(event) => updateSource(index, { enabled: event.target.checked })}
                  />
                  启用
                </label>
              </div>
              <div style={gridStyle}>
                <label style={fieldStyle}>
                  id
                  <input
                    style={inputStyle}
                    value={source.id}
                    onChange={(event) => updateSource(index, { id: event.target.value })}
                  />
                </label>
                <label style={fieldStyle}>
                  类型
                  <select
                    style={inputStyle}
                    value={source.type}
                    onChange={(event) =>
                      updateSource(index, { type: event.target.value as SourceRow['type'] })
                    }
                  >
                    <option value="rss">rss</option>
                    <option value="atom">atom</option>
                    <option value="jsonapi">jsonapi</option>
                  </select>
                </label>
                <label style={fieldStyle}>
                  url
                  <input
                    style={inputStyle}
                    value={source.url}
                    onChange={(event) => updateSource(index, { url: event.target.value })}
                  />
                </label>
                <label style={fieldStyle}>
                  频道
                  <input
                    style={inputStyle}
                    value={source.channel}
                    onChange={(event) => updateSource(index, { channel: event.target.value })}
                  />
                </label>
                <label style={fieldStyle}>
                  interval（可选）
                  <input
                    style={inputStyle}
                    value={source.interval ?? ''}
                    onChange={(event) => updateSource(index, { interval: event.target.value })}
                  />
                </label>
              </div>
              <div className="action-buttons">
                <button disabled={busy} onClick={() => void testSource(source)}>
                  测试抓取
                </button>
                <button
                  disabled={busy}
                  onClick={() => setSources((current) => current.filter((_row, i) => i !== index))}
                >
                  删除
                </button>
              </div>
            </div>
          ))}
        </>
      )}

      {tab === 'channels' && !loading && (
        <>
          <div className="action-buttons">
            <button disabled={busy} onClick={() => void saveChannels()}>
              保存频道
            </button>
          </div>

          {channels.map((channel, index) => (
            <div key={`${channel.id}-${index}`} className="action-card">
              <div className="action-head">
                <strong>{channel.title || channel.id}</strong>
                <span className="room-chip">{channel.zone}</span>
              </div>
              <div style={gridStyle}>
                <label style={fieldStyle}>
                  id
                  <input
                    style={inputStyle}
                    value={channel.id}
                    onChange={(event) => updateChannel(index, { id: event.target.value })}
                  />
                </label>
                <label style={fieldStyle}>
                  title
                  <input
                    style={inputStyle}
                    value={channel.title}
                    onChange={(event) => updateChannel(index, { title: event.target.value })}
                  />
                </label>
                <label style={fieldStyle}>
                  zone
                  <select
                    style={inputStyle}
                    value={channel.zone}
                    onChange={(event) => updateChannel(index, { zone: event.target.value as Zone })}
                  >
                    <option value="inbox">inbox</option>
                    <option value="channels">channels</option>
                    <option value="outbox">outbox</option>
                    <option value="sent">sent</option>
                    <option value="archive">archive</option>
                  </select>
                </label>
                <label style={fieldStyle}>
                  retention
                  <select
                    style={inputStyle}
                    value={channel.retention}
                    onChange={(event) =>
                      updateChannel(index, { retention: event.target.value as Retention })
                    }
                  >
                    <option value="short">short</option>
                    <option value="normal">normal</option>
                    <option value="forever">forever</option>
                  </select>
                </label>
                <label style={{ display: 'flex', gap: 4, fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={channel.subscribable ?? false}
                    onChange={(event) => updateChannel(index, { subscribable: event.target.checked })}
                  />
                  subscribable
                </label>
              </div>
            </div>
          ))}
        </>
      )}

      {tab === 'deliverers' && !loading && (
        <>
          {deliverers.length === 0 && <p className="muted">还没有发送渠道。</p>}

          {delivererErrors.length > 0 && (
            <div className="action-card" style={{ borderColor: '#c0392b' }}>
              <strong>投递器插件清单有问题</strong>
              {delivererErrors.map((item) => (
                <p key={item.id} className="muted" style={{ margin: '4px 0' }}>
                  {item.id}：{item.error}
                </p>
              ))}
            </div>
          )}

          {deliverers.map((row, index) => (
            <div key={`${row.id}-${index}`} className="action-card">
              <div className="action-head">
                <strong>{row.id || '新渠道'}</strong>
                {row.masked && <span className="room-chip">密钥 {row.masked}</span>}
                {row.type === 'plugin' &&
                  row.plugin &&
                  !delivererPlugins.some((plugin) => plugin.id === row.plugin) && (
                    <span className="room-chip" style={{ color: '#c0392b' }}>
                      插件未安装
                    </span>
                  )}
                <label style={{ display: 'flex', gap: 4, fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={row.enabled}
                    onChange={(event) => updateDeliverer(index, { enabled: event.target.checked })}
                  />
                  启用
                </label>
              </div>
              <div style={gridStyle}>
                <label style={fieldStyle}>
                  id
                  <input
                    style={inputStyle}
                    value={row.id}
                    onChange={(event) => updateDeliverer(index, { id: event.target.value })}
                  />
                </label>
                <label style={fieldStyle}>
                  类型
                  <select
                    style={inputStyle}
                    value={row.type}
                    onChange={(event) =>
                      updateDeliverer(index, { type: event.target.value as DelivererType })
                    }
                  >
                    <option value="smtp">smtp</option>
                    <option value="serverchan">serverchan</option>
                    <option value="webhook">webhook</option>
                    <option value="plugin">plugin（投递器插件）</option>
                  </select>
                </label>

                {row.type === 'plugin' && (
                  <>
                    <label style={fieldStyle}>
                      投递器插件
                      <select
                        style={inputStyle}
                        value={row.plugin}
                        onChange={(event) => updateDeliverer(index, { plugin: event.target.value })}
                      >
                        <option value="">（选择一个已安装的投递器）</option>
                        {delivererPlugins.map((plugin) => (
                          <option key={plugin.id} value={plugin.id}>
                            {plugin.name}（{plugin.id}）
                          </option>
                        ))}
                      </select>
                    </label>
                    <label style={fieldStyle}>
                      options（JSON，仅非密钥配置）
                      <textarea
                        style={{ ...inputStyle, minHeight: 72, fontFamily: 'monospace' }}
                        value={row.optionsText}
                        onChange={(event) => updateDeliverer(index, { optionsText: event.target.value })}
                      />
                    </label>
                    <p className="muted" style={{ fontSize: 12 }}>
                      密钥不要写在这里——请在「插件密钥」页登记，插件用 <code>ctx.secret()</code> 读。
                      {row.plugin &&
                        delivererPlugins.find((item) => item.id === row.plugin)?.requiresTarget === false &&
                        '这个渠道自带收件人，测试时地址可以留空。'}
                    </p>
                  </>
                )}

                {row.type === 'smtp' && (
                  <>
                    <label style={fieldStyle}>
                      host
                      <input
                        style={inputStyle}
                        value={row.host}
                        onChange={(event) => updateDeliverer(index, { host: event.target.value })}
                      />
                    </label>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                      <label style={fieldStyle}>
                        port
                        <input
                          style={inputStyle}
                          type="number"
                          value={row.port}
                          onChange={(event) => updateDeliverer(index, { port: Number(event.target.value) })}
                        />
                      </label>
                      <label style={{ display: 'flex', gap: 4, fontSize: 13, alignItems: 'center' }}>
                        <input
                          type="checkbox"
                          checked={row.secure}
                          onChange={(event) => updateDeliverer(index, { secure: event.target.checked })}
                        />
                        secure
                      </label>
                    </div>
                    <label style={fieldStyle}>
                      user
                      <input
                        style={inputStyle}
                        value={row.user}
                        onChange={(event) => updateDeliverer(index, { user: event.target.value })}
                      />
                    </label>
                    <label style={fieldStyle}>
                      from（可选）
                      <input
                        style={inputStyle}
                        value={row.from}
                        onChange={(event) => updateDeliverer(index, { from: event.target.value })}
                      />
                    </label>
                    <label style={fieldStyle}>
                      pass（留空保留原密码）
                      <input
                        style={inputStyle}
                        type="password"
                        placeholder="留空保留原密码"
                        value={row.pass}
                        onChange={(event) => updateDeliverer(index, { pass: event.target.value })}
                      />
                    </label>
                  </>
                )}

                {row.type === 'serverchan' && (
                  <>
                    <label style={fieldStyle}>
                      sendkey（留空保留原值）
                      <input
                        style={inputStyle}
                        type="password"
                        placeholder="留空保留原 sendkey"
                        value={row.sendkey}
                        onChange={(event) => updateDeliverer(index, { sendkey: event.target.value })}
                      />
                    </label>
                    <label style={fieldStyle}>
                      baseUrl（可选，留空用默认）
                      <input
                        style={inputStyle}
                        placeholder="https://sctapi.ftqq.com"
                        value={row.baseUrl}
                        onChange={(event) => updateDeliverer(index, { baseUrl: event.target.value })}
                      />
                    </label>
                  </>
                )}

                {row.type === 'webhook' && (
                  <>
                    <label style={fieldStyle}>
                      url（留空保留原值）
                      <input
                        style={inputStyle}
                        type="password"
                        placeholder="留空保留原 url"
                        value={row.url}
                        onChange={(event) => updateDeliverer(index, { url: event.target.value })}
                      />
                    </label>
                    <label style={fieldStyle}>
                      format
                      <select
                        style={inputStyle}
                        value={row.format}
                        onChange={(event) =>
                          updateDeliverer(index, { format: event.target.value as 'markdown' | 'json' })
                        }
                      >
                        <option value="markdown">markdown</option>
                        <option value="json">json</option>
                      </select>
                    </label>
                  </>
                )}
              </div>
              <div className="action-buttons">
                <input
                  style={{ ...inputStyle, width: 220 }}
                  placeholder={
                    row.type === 'plugin' &&
                    delivererPlugins.find((item) => item.id === row.plugin)?.requiresTarget === false
                      ? '这个渠道不需要地址'
                      : '测试目标（邮箱 / 地址）'
                  }
                  value={testTargets[row.id] ?? ''}
                  onChange={(event) =>
                    setTestTargets((current) => ({ ...current, [row.id]: event.target.value }))
                  }
                />
                <button disabled={busy} onClick={() => void testDeliverer(row)}>
                  发送测试
                </button>
                <button
                  disabled={busy}
                  onClick={() => setDeliverers((current) => current.filter((_item, i) => i !== index))}
                >
                  删除
                </button>
              </div>
            </div>
          ))}

          <div className="action-buttons">
            <button disabled={busy} onClick={addDeliverer}>
              新增渠道
            </button>
            <button disabled={busy} onClick={() => void saveDeliverers()}>
              保存全部
            </button>
          </div>
        </>
      )}

      {tab === 'secrets' && !loading && (
        <>
          <p className="muted" style={{ fontSize: 13 }}>
            插件清单里写 <code>secret:&lt;名字&gt;</code>，运行时用 <code>ctx.secret('&lt;名字&gt;')</code> 读。
            这里登记的是<strong>给插件看</strong>的钥匙；AI 接口的 key 与发送渠道的凭据不在此处，
            它们只在内核里用，插件拿不到（见 docs/plugin-guide.md §4）。
          </p>

          {secrets.length === 0 && <p className="muted">还没有登记任何密钥。</p>}

          {secrets.map((row, index) => (
            <div key={`${row.name}-${index}`} className="action-card">
              <div className="action-head">
                <strong>{row.name || '新密钥'}</strong>
                {row.masked && <span className="room-chip">当前值 {row.masked}</span>}
                {row.configured === false && <span className="room-chip">解不开，请重录</span>}
              </div>
              <div style={gridStyle}>
                <label style={fieldStyle}>
                  名字（清单里 <code>secret:</code> 后面那一截，小写字母数字与 . _ -）
                  <input
                    style={inputStyle}
                    placeholder="例如 push-key"
                    value={row.name}
                    onChange={(event) => updateSecret(index, { name: event.target.value })}
                  />
                </label>
                <label style={fieldStyle}>
                  备注（只给房主看）
                  <input
                    style={inputStyle}
                    placeholder="这把钥匙是做什么的、在哪申请的"
                    value={row.note}
                    onChange={(event) => updateSecret(index, { note: event.target.value })}
                  />
                </label>
                <label style={fieldStyle}>
                  值（留空保留原值）
                  <input
                    style={inputStyle}
                    type="password"
                    placeholder={row.masked && row.configured !== false ? '留空保留原值' : '第一次必须填'}
                    value={row.value}
                    onChange={(event) => updateSecret(index, { value: event.target.value })}
                  />
                </label>
              </div>
              <div className="action-buttons">
                <button
                  disabled={busy}
                  onClick={() => setSecrets((current) => current.filter((_item, i) => i !== index))}
                >
                  删除
                </button>
              </div>
            </div>
          ))}

          <div className="action-buttons">
            <button disabled={busy} onClick={addSecret}>
              新增密钥
            </button>
            <button disabled={busy} onClick={() => void saveSecrets()}>
              保存全部
            </button>
          </div>
        </>
      )}

      {tab === 'site' && !loading && site && (
        <>
          <div className="action-buttons">
            <button disabled={busy} onClick={() => void saveSite()}>
              保存站点配置
            </button>
          </div>

          <div className="action-card" style={gridStyle}>
            <label style={fieldStyle}>
              站名
              <input
                style={inputStyle}
                value={site.site.name}
                onChange={(event) => updateSite({ site: { ...site.site, name: event.target.value } })}
              />
            </label>
            <label style={fieldStyle}>
              timezone
              <input
                style={inputStyle}
                value={site.site.timezone}
                onChange={(event) => updateSite({ site: { ...site.site, timezone: event.target.value } })}
              />
            </label>
            <label style={fieldStyle}>
              locale
              <input
                style={inputStyle}
                value={site.site.locale}
                onChange={(event) => updateSite({ site: { ...site.site, locale: event.target.value } })}
              />
            </label>
            <label style={fieldStyle}>
              日报送达·小时（Asia/Shanghai）
              <input
                style={inputStyle}
                type="number"
                min={0}
                max={23}
                value={site.delivery?.daily?.hour ?? 8}
                onChange={(event) =>
                  updateDelivery({
                    daily: {
                      hour: Math.max(0, Math.min(23, Number(event.target.value))),
                      minute: site.delivery?.daily?.minute ?? 0,
                    },
                  })
                }
              />
            </label>
            <label style={fieldStyle}>
              日报送达·分钟
              <input
                style={inputStyle}
                type="number"
                min={0}
                max={59}
                value={site.delivery?.daily?.minute ?? 0}
                onChange={(event) =>
                  updateDelivery({
                    daily: {
                      hour: site.delivery?.daily?.hour ?? 8,
                      minute: Math.max(0, Math.min(59, Number(event.target.value))),
                    },
                  })
                }
              />
            </label>
            <label style={fieldStyle}>
              周报送达·星期
              <select
                style={inputStyle}
                value={site.delivery?.weekly?.weekday ?? 6}
                onChange={(event) =>
                  updateDelivery({
                    weekly: { weekday: Number(event.target.value), hour: site.delivery?.weekly?.hour ?? 10 },
                  })
                }
              >
                {[
                  ['周日', 0], ['周一', 1], ['周二', 2], ['周三', 3],
                  ['周四', 4], ['周五', 5], ['周六', 6],
                ].map(([label, value]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </label>
            <label style={fieldStyle}>
              周报送达·小时（Asia/Shanghai）
              <input
                style={inputStyle}
                type="number"
                min={0}
                max={23}
                value={site.delivery?.weekly?.hour ?? 10}
                onChange={(event) =>
                  updateDelivery({
                    weekly: {
                      weekday: site.delivery?.weekly?.weekday ?? 6,
                      hour: Math.max(0, Math.min(23, Number(event.target.value))),
                    },
                  })
                }
              />
            </label>
            <label style={fieldStyle}>
              maxConcurrentAgents
              <input
                style={inputStyle}
                type="number"
                value={site.runtime.maxConcurrentAgents}
                onChange={(event) =>
                  updateSite({
                    runtime: { ...site.runtime, maxConcurrentAgents: Number(event.target.value) },
                  })
                }
              />
            </label>
            <label style={fieldStyle}>
              defaultTimeoutSec
              <input
                style={inputStyle}
                type="number"
                value={site.runtime.defaultTimeoutSec}
                onChange={(event) =>
                  updateSite({
                    runtime: { ...site.runtime, defaultTimeoutSec: Number(event.target.value) },
                  })
                }
              />
            </label>
            <label style={fieldStyle}>
              aiMonthlyBudgetUsd
              <input
                style={inputStyle}
                type="number"
                value={site.runtime.aiMonthlyBudgetUsd}
                onChange={(event) =>
                  updateSite({
                    runtime: { ...site.runtime, aiMonthlyBudgetUsd: Number(event.target.value) },
                  })
                }
              />
            </label>
          </div>
        </>
      )}

      {tab === 'accounts' && !loading && (
        <>
          <div className="action-card" style={gridStyle}>
            <strong>新建成员</strong>
            <label style={fieldStyle}>
              username
              <input
                style={inputStyle}
                value={createUser.username}
                onChange={(event) => setCreateUser({ ...createUser, username: event.target.value })}
              />
            </label>
            <label style={fieldStyle}>
              display_name
              <input
                style={inputStyle}
                value={createUser.display_name}
                onChange={(event) => setCreateUser({ ...createUser, display_name: event.target.value })}
              />
            </label>
            <label style={fieldStyle}>
              密码（至少 8 位）
              <input
                style={inputStyle}
                type="password"
                value={createUser.password}
                onChange={(event) => setCreateUser({ ...createUser, password: event.target.value })}
              />
            </label>
            <div className="action-buttons">
              <button disabled={busy} onClick={() => void submitCreateUser()}>
                创建成员
              </button>
            </div>
          </div>

          {users.map((user) => (
            <div key={user.username} className="action-card">
              <div className="action-head">
                <strong>{user.display_name}</strong>
                <span className="room-chip">{user.username}</span>
                <span className={`mode-badge ${user.role === 'admin' ? 'mode-reference' : 'mode-copy'}`}>
                  {user.role === 'admin' ? '管理员' : '成员'}
                </span>
                <span className="room-chip">{user.status === 'active' ? '启用' : '停用'}</span>
              </div>
              <div className="action-buttons">
                <input
                  style={{ ...inputStyle, width: 200 }}
                  type="password"
                  placeholder="新密码（至少 8 位）"
                  value={resetPasswords[user.username] ?? ''}
                  onChange={(event) =>
                    setResetPasswords((current) => ({ ...current, [user.username]: event.target.value }))
                  }
                />
                <button disabled={busy} onClick={() => void resetPassword(user)}>
                  重置密码
                </button>
                <button disabled={busy} onClick={() => void toggleUser(user)}>
                  {user.status === 'active' ? '禁用' : '启用'}
                </button>
              </div>
            </div>
          ))}

          <div className="action-card" style={gridStyle}>
            <strong>修改我的密码</strong>
            <label style={fieldStyle}>
              当前密码
              <input
                style={inputStyle}
                type="password"
                value={passwordForm.currentPassword}
                onChange={(event) =>
                  setPasswordForm({ ...passwordForm, currentPassword: event.target.value })
                }
              />
            </label>
            <label style={fieldStyle}>
              新密码（至少 8 位）
              <input
                style={inputStyle}
                type="password"
                value={passwordForm.newPassword}
                onChange={(event) => setPasswordForm({ ...passwordForm, newPassword: event.target.value })}
              />
            </label>
            <div className="action-buttons">
              <button disabled={busy} onClick={() => void submitPassword()}>
                修改密码
              </button>
            </div>
          </div>
        </>
      )}

      {tab === 'changes' && <ChangesCenter />}
    </div>
  );
}
