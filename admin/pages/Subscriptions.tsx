import { useEffect, useState } from 'react';
import { subscriptionApi, type SubscriptionView } from '../api';

interface ChannelOption { id: string; title: string; description?: string; sendAt?: string }
interface DelivererOption { id: string; type: string; requiresTarget?: boolean }

export default function Subscriptions() {
  const [channels, setChannels] = useState<ChannelOption[]>([]);
  const [deliverers, setDeliverers] = useState<DelivererOption[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [profile, setProfile] = useState('');
  const [deliverer, setDeliverer] = useState('');
  const [target, setTarget] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [maxItemsPerChannel, setMaxItemsPerChannel] = useState(0);
  const [maxItemsTotal, setMaxItemsTotal] = useState(0);
  const [lastDelivery, setLastDelivery] = useState<SubscriptionView['lastDelivery']>(null);
  const [loaded, setLoaded] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    subscriptionApi
      .options()
      .then((data) => {
        setChannels(data.channels);
        setDeliverers(data.deliverers);
        const sub = data.subscription;
        if (sub) {
          setSelected(sub.channels);
          setProfile(sub.profile);
          setDeliverer(sub.deliverer);
          setTarget(sub.target);
          setEnabled(sub.enabled);
          setMaxItemsPerChannel(sub.maxItemsPerChannel);
          setMaxItemsTotal(sub.maxItemsTotal);
          setLastDelivery(sub.lastDelivery ?? null);
        } else {
          setSelected(data.channels.map((c) => c.id));
          setDeliverer(data.deliverers[0]?.id ?? '');
        }
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setLoaded(true));
  }, []);

  const toggle = (id: string) =>
    setSelected((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));

  const delivererType = deliverers.find((item) => item.id === deliverer)?.type;
  // 自带收件人的渠道（投递器插件宣言 requiresTarget: false）不需要填地址
  const needsTarget = deliverers.find((item) => item.id === deliverer)?.requiresTarget ?? true;

  const save = async () => {
    setMessage('');
    setError('');
    if (selected.length === 0) return setError('至少选一条要收的消息');
    // 个人情况是选填：留空时下游按通用口味生成，不该因为它挡住保存
    if (!deliverer) return setError('请选择发送渠道');
    if (needsTarget && !target.trim()) return setError('请填写目标地址');
    if (delivererType === 'smtp' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target.trim())) {
      return setError('SMTP 渠道的目标地址必须是邮箱');
    }
    try {
      await subscriptionApi.save({
        enabled, channels: selected, profile, deliverer, target, maxItemsPerChannel, maxItemsTotal,
      });
      setMessage('已保存');
    } catch (err) {
      setError((err as Error).message);
    }
  };

  if (!loaded) return <div className="placeholder"><p className="muted">正在加载订阅…</p></div>;

  return (
    <div className="subscription-page">
      <section className="card">
        <h2>订阅中心</h2>
        <p className="muted">选要收的消息、填投递地址和你的大致情况。每天凌晨 04:00 采集与成稿，到点自动投递。</p>

        <h3>要收哪些</h3>
        <div className="check-grid">
          {channels.map((channel) => (
            <label key={channel.id} className="check-item">
              <input type="checkbox" checked={selected.includes(channel.id)} onChange={() => toggle(channel.id)} />
              <span>
                {channel.title}
                {channel.sendAt ? <span className="muted"> · {channel.sendAt}</span> : null}
              </span>
            </label>
          ))}
        </div>
        <p className="muted">到点自动送到你填的地址，不用手动来取。</p>

        <h3>个人情况（选填）</h3>
        <textarea
          className="text-input"
          rows={5}
          maxLength={2000}
          value={profile}
          onChange={(event) => setProfile(event.target.value)}
          placeholder="例如：35 岁，制造业项目经理，已婚有一孩，正在考虑职业转型，希望发展能带来现金流的副业，风险偏好中等。"
        />
        <p className="muted">
          填了会发送给 AI 服务用于生成定制建议；留空则按通用口味生成。都不会展示给其他订阅者。
        </p>

        <div className="form-grid">
          <label>
            发送渠道
            <select value={deliverer} onChange={(event) => setDeliverer(event.target.value)}>
              <option value="">请选择</option>
              {deliverers.map((item) => (
                <option key={item.id} value={item.id}>{item.id}（{item.type}）</option>
              ))}
            </select>
          </label>
          <label>
            目标地址{needsTarget ? '' : '（这个渠道自带收件人，可留空）'}
            <input
              className="text-input"
              value={target}
              onChange={(event) => setTarget(event.target.value)}
              placeholder={
                !needsTarget
                  ? '不用填'
                  : delivererType === 'smtp'
                    ? '接收日报的邮箱'
                    : '目标标记（webhook / serverchan 不用于投递）'
              }
            />
          </label>
          <label>
            每类上限（0=不限）
            <input className="text-input" type="number" min={0} value={maxItemsPerChannel} onChange={(event) => setMaxItemsPerChannel(Number(event.target.value))} />
          </label>
          <label>
            总上限（0=不限）
            <input className="text-input" type="number" min={0} value={maxItemsTotal} onChange={(event) => setMaxItemsTotal(Number(event.target.value))} />
          </label>
        </div>
        <p className="muted">候选默认「0=不限」：去重归档后的当天全部资讯都会交给主编挑选。填正数只是应急安全阀，会按类别轮转截断，日常不建议。</p>

        <label className="check-item">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          启用订阅
        </label>

        <div className="actions-row">
          <button onClick={save}>保存</button>
        </div>
        {message && <p className="muted">{message}</p>}
        {error && <p className="error">{error}</p>}

        <h3>最近投递</h3>
        {lastDelivery ? (
          <p className="muted">
            {lastDelivery.id} · {lastDelivery.status} · {lastDelivery.at}
            {lastDelivery.error ? ` · ${lastDelivery.error}` : ''}
          </p>
        ) : (
          <p className="muted">还没有投递记录。</p>
        )}
      </section>
    </div>
  );
}
