import { useCallback, useEffect, useState } from 'react';
import { adminApi, type ChangeDetailView, type ChangeRecordView } from '../api';

const STATUSES = [
  ['proposed', '待审'],
  ['applied', '已应用'],
  ['rejected', '已驳回'],
  ['failed', '已失败'],
  ['rolled-back', '已回滚'],
] as const;

const STATUS_LABEL: Record<string, string> = Object.fromEntries(STATUSES);

const SCOPES = [
  ['all', '全部'],
  ['agent', '猫'],
  ['shared', '共享库'],
] as const;

function targetLabel(item: { scope?: string; target: string }): string {
  return item.scope === 'shared' ? `共享库 · ${item.target}` : `猫 · ${item.target}`;
}

const rowStyle = {
  display: 'flex',
  justifyContent: 'space-between',
  gap: 8,
  fontSize: 13,
  padding: '6px 0',
  borderBottom: '1px dashed var(--line)',
} as const;

export default function ChangesCenter() {
  const [status, setStatus] = useState<string>('proposed');
  const [scope, setScope] = useState<string>('all');
  const [items, setItems] = useState<ChangeRecordView[]>([]);
  const [detail, setDetail] = useState<ChangeDetailView | null>(null);
  const [note, setNote] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await adminApi.changes({ status, ...(scope === 'all' ? {} : { scope }) });
      setItems(result.changes);
      if (result.changes[0]) setDetail(await adminApi.change(result.changes[0].id));
      else setDetail(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [status, scope]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const source = new EventSource('/api/stream');
    const refresh = () => void load();
    for (const type of ['change.proposed', 'change.applied', 'change.rejected', 'change.rolled-back', 'change.verification']) {
      source.addEventListener(type, refresh);
    }
    return () => source.close();
  }, [load]);

  const act = async (id: string, action: 'approve' | 'reject' | 'rollback') => {
    setBusy(`${id}:${action}`);
    setError('');
    try {
      if (action === 'approve') await adminApi.approveChange(id);
      if (action === 'reject') await adminApi.rejectChange(id, note);
      if (action === 'rollback') await adminApi.rollbackChange(id);
      setNote('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div className="data-tabs">
        {STATUSES.map(([key, label]) => (
          <button key={key} className={status === key ? 'active' : ''} onClick={() => setStatus(key)}>
            {label}
          </button>
        ))}
      </div>
      <div className="data-filters">
        {SCOPES.map(([key, label]) => (
          <button key={key} className={scope === key ? 'active' : ''} onClick={() => setScope(key)}>
            {label}
          </button>
        ))}
      </div>
      {error && <p className="error">{error}</p>}
      {loading && <p className="muted">加载中…</p>}
      {!loading && items.length === 0 && <p className="muted">这个状态下没有变更。</p>}
      <div style={{ display: 'grid', gap: 8 }}>
        {items.map((item) => (
          <button
            key={item.id}
            className="card"
            style={{ textAlign: 'left', justifyItems: 'start', width: '100%' }}
            onClick={() => void adminApi.change(item.id).then(setDetail).catch((e) => setError(String(e)))}
          >
            <strong>{targetLabel(item)}</strong>
            <span className="muted">
              {item.actor} · {item.source === 'auto' ? '自动' : '提案'} · {item.files.length} 个文件
            </span>
            <span className="muted">{STATUS_LABEL[item.status] ?? item.status} · {item.created_at}</span>
            <span>{item.reason}</span>
          </button>
        ))}
      </div>

      {detail && (
        <section className="card" style={{ display: 'grid', gap: 10 }}>
          <div style={rowStyle}><span>变更</span><span>{detail.change.id}</span></div>
          <div style={rowStyle}><span>提交者</span><span>{detail.change.actor}</span></div>
          <div style={rowStyle}><span>目标</span><span>{targetLabel(detail.change)}</span></div>
          {detail.impacted && (
            <div style={rowStyle}>
              <span>受影响猫</span>
              <span>{detail.impacted.map((item) => item.agentId).join('、') || '当前无人引用'}</span>
            </div>
          )}
          <div style={rowStyle}><span>状态</span><span>{STATUS_LABEL[detail.change.status] ?? detail.change.status}</span></div>
          {detail.change.verification.run_id && (
            <div style={rowStyle}><span>验证</span><span>{detail.change.verification.status}</span></div>
          )}
          {detail.contents.map((file) => (
            <details key={file.path} open>
              <summary>{file.path}</summary>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <pre style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{file.before || '（空）'}</pre>
                <pre style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{file.after || '（空）'}</pre>
              </div>
            </details>
          ))}
          {detail.change.status === 'proposed' && (
            <div style={{ display: 'grid', gap: 8 }}>
              <input placeholder="驳回原因（驳回时必填）" value={note} onChange={(e) => setNote(e.target.value)} />
              <div className="action-buttons">
                <button disabled={Boolean(busy)} onClick={() => void act(detail.change.id, 'approve')}>
                  {busy.endsWith(':approve') ? '应用中…' : '批准并应用'}
                </button>
                <button disabled={Boolean(busy) || !note.trim()} onClick={() => void act(detail.change.id, 'reject')}>
                  驳回
                </button>
              </div>
            </div>
          )}
          {detail.change.status === 'applied' && (
            <div className="action-buttons">
              <button disabled={Boolean(busy)} onClick={() => void act(detail.change.id, 'rollback')}>
                {busy.endsWith(':rollback') ? '回滚中…' : '回滚'}
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
