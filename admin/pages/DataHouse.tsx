import { useEffect, useState } from 'react';
import { useAuth } from '../App';
import { api, type PositionView } from '../api';
import type { DataRecord } from '../types';

const ZONES = [
  ['channels', '成品'],
  ['inbox', '素材'],
  ['outbox', '待发'],
  ['sent', '已发'],
  ['archive', '存档'],
] as const;

const CHANNEL_FILTERS = [
  ['news-invest', '投资'],
  ['news-startup', '创业'],
  ['news-side', '副业'],
  ['news-career', '职业'],
  ['news-topic', '选题'],
  ['news-life', '惠民'],
] as const;

const ALL_CHANNELS: string[] = CHANNEL_FILTERS.map(([key]) => key);

const POSITION_LEGS = [
  ['equity', '权益 · 主动混合基金'],
  ['dividend', '红利低波'],
  ['bond', '债券 · 中证全债'],
] as const;

/** 仓位建议只读栏：数字来自确定性规则，不提供手动覆盖旋钮。 */
function PositionCard() {
  const [data, setData] = useState<PositionView | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    api.investPosition()
      .then((result) => { if (alive) setData(result.position); })
      .catch((err: unknown) => { if (alive) setError(err instanceof Error ? err.message : String(err)); });
    return () => { alive = false; };
  }, []);

  if (error) return <section className="position-card"><p className="error">仓位建议暂不可用：{error}</p></section>;
  if (!data) return <section className="position-card"><p className="muted">正在读取仓位建议…</p></section>;

  const change = data.change_pp;
  return (
    <section className="position-card">
      <div className="position-head">
        <h2>仓位建议</h2>
        <span className="meta">{data.as_of} · 周频 · {data.regime_label} · 温度 {data.temperature.toFixed(1)}（{data.zone_label}）</span>
      </div>
      <div className="position-legs">
        {POSITION_LEGS.map(([key, label]) => (
          <div className="position-leg" key={key}>
            <span>{label}</span>
            <div className="position-bar"><i style={{ width: `${data[key]}%` }} /></div>
            <strong>{data[key]}%</strong>
          </div>
        ))}
      </div>
      <p className="meta">
        上周权益 {data.previous_equity}% → 本周 {data.equity}%
        {change === 0 ? '（维持不变）' : `（${change > 0 ? '加' : '减'} ${Math.abs(change)}pp）`}
        {' · '}模型 {data.model_version}
      </p>
    </section>
  );
}

export default function DataHouse() {
  const { user } = useAuth();
  const admin = user?.role === 'admin';
  const [zone, setZone] = useState<string>('channels');
  const [records, setRecords] = useState<DataRecord[]>([]);
  const [active, setActive] = useState<DataRecord | null>(null);
  const [channels, setChannels] = useState<string[]>(ALL_CHANNELS);

  useEffect(() => {
    api
      .data(zone)
      .then((data) => setRecords(data.records))
      .catch(() => setRecords([]));
  }, [zone]);

  const counts = records.reduce<Record<string, number>>((acc, record) => {
    acc[record.channel] = (acc[record.channel] ?? 0) + 1;
    return acc;
  }, {});
  const allSelected = channels.length === ALL_CHANNELS.length;
  const noneSelected = channels.length === 0;
  const visibleRecords =
    zone === 'channels' && !allSelected ? records.filter((record) => channels.includes(record.channel)) : records;

  const toggleAll = () => setChannels(allSelected ? [] : ALL_CHANNELS);
  const toggleChannel = (channel: string) =>
    setChannels((current) =>
      current.includes(channel) ? current.filter((item) => item !== channel) : [...current, channel],
    );

  return (
    <div className="data-grid">
      <PositionCard />
      <div className="data-tabs">
        {ZONES.filter(([key]) => admin || key === 'channels').map(([key, label]) => (
          <button key={key} className={zone === key ? 'active' : ''} onClick={() => setZone(key)}>
            {label}
          </button>
        ))}
      </div>

      {zone === 'channels' && (
        <div className="data-filters">
          <button className={allSelected ? 'active' : ''} onClick={toggleAll}>
            全部
          </button>
          {CHANNEL_FILTERS.map(([key, label]) => (
            <button
              key={key}
              className={channels.includes(key) ? 'active' : ''}
              onClick={() => toggleChannel(key)}
            >
              {label} {counts[key] ?? 0}
            </button>
          ))}
        </div>
      )}

      {zone === 'channels' && noneSelected && <p className="muted">还没有选择分类，勾选上方分类查看记录。</p>}

      {!(zone === 'channels' && noneSelected) && visibleRecords.length === 0 && (
        <p className="muted">这个区域还是空的。</p>
      )}

      {!noneSelected &&
        visibleRecords.map((record) => (
          <article key={record.id} className="record" onClick={() => setActive(record)}>
            <h3>{record.body.split('\n')[0]?.replace(/^#+\s*/, '') || record.id}</h3>
            <div className="meta">
              <span>{record.channel}</span>
              <span>{record.agent}</span>
              <span>{record.created_at}</span>
            </div>
          </article>
        ))}

      {active && (
        <div className="panel-backdrop" onClick={() => setActive(null)}>
          <aside className="panel" onClick={(event) => event.stopPropagation()}>
            <button className="panel-close" onClick={() => setActive(null)} title="关上" aria-label="关上" />
            <h2>{active.channel}</h2>
            <div className="meta meta-row">
              <span>{active.id}</span>
              <span>{active.status}</span>
              <span>{active.created_at}</span>
            </div>
            <pre>{active.body}</pre>
          </aside>
        </div>
      )}
    </div>
  );
}
