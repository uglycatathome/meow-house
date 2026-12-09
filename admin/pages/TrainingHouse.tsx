import { useEffect, useMemo, useState } from 'react';
import type { ActionParam, RoomId } from '../types';
import { adminApi, type ActionMetaView } from '../api';
import { ROOMS } from '../room/layout';

const ROOM_OPTIONS = Object.values(ROOMS);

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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败';
}

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${label} 不是合法 JSON`);
  }
}

interface EditState {
  name: string;
  description: string;
  room: RoomId;
  paramsText: string;
  read: string;
  write: string;
  aiText: string;
  onError: 'stop' | 'continue';
  prompt: string;
}

interface CreateState {
  id: string;
  name: string;
  description: string;
  room: RoomId;
  paramsText: string;
  read: string;
  write: string;
  prompt: string;
}

const EMPTY_CREATE: CreateState = {
  id: '',
  name: '',
  description: '',
  room: 'training-house',
  paramsText: '[]',
  read: '',
  write: '',
  prompt: '',
};

export default function TrainingHouse() {
  const [actions, setActions] = useState<ActionMetaView[]>([]);
  const [errors, setErrors] = useState<Array<{ id: string; error: string }>>([]);
  const [pageError, setPageError] = useState('');
  const [notice, setNotice] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [edit, setEdit] = useState<EditState | null>(null);
  const [creating, setCreating] = useState(false);
  const [create, setCreate] = useState<CreateState>(EMPTY_CREATE);
  const [busy, setBusy] = useState(false);

  const selected = useMemo(
    () => actions.find((action) => action.id === selectedId) ?? null,
    [actions, selectedId],
  );

  const reload = async () => {
    setPageError('');
    try {
      const data = await adminApi.actions();
      setActions(data.actions);
      setErrors(data.errors);
    } catch (error) {
      setPageError(messageOf(error));
    }
  };

  useEffect(() => {
    void reload();
  }, []);

  const openEdit = (action: ActionMetaView) => {
    setCreating(false);
    setNotice('');
    setPageError('');
    setSelectedId(action.id);
    setEdit({
      name: action.name,
      description: action.description ?? '',
      room: action.room as RoomId,
      paramsText: JSON.stringify(action.params, null, 2),
      read: action.io.read.join(', '),
      write: action.io.write.join(', '),
      aiText: JSON.stringify(action.ai ?? null, null, 2),
      onError: action.onError,
      prompt: action.prompt ?? '',
    });
  };

  const closePanel = () => {
    setSelectedId(null);
    setEdit(null);
  };

  const saveAction = async (action: ActionMetaView) => {
    if (!edit) return;
    setBusy(true);
    setPageError('');
    setNotice('');
    try {
      const name = edit.name.trim();
      if (!name) throw new Error('名称不能为空');
      const params = parseJson(edit.paramsText, '参数');
      if (!Array.isArray(params)) throw new Error('参数必须是 JSON 数组');
      const ai = edit.aiText.trim() ? parseJson(edit.aiText, 'AI 配置') : null;
      const prompt = action.prompt === null ? edit.prompt.trim() || '（无提示词）' : edit.prompt;

      if (!window.confirm(`将影响 ${action.usage.referenced} 只引用此 action 的猫，复制模式的猫不受影响。确定保存？`)) {
        return;
      }

      await adminApi.updateAction(action.id, {
        name,
        description: edit.description.trim() || undefined,
        room: edit.room,
        params: params as ActionParam[],
        io: { read: splitList(edit.read), write: splitList(edit.write) },
        ai,
        onError: edit.onError,
        prompt,
      });
      setNotice(`已保存 ${action.name}`);
      closePanel();
      await reload();
    } catch (error) {
      setPageError(messageOf(error));
    } finally {
      setBusy(false);
    }
  };

  const createAction = async () => {
    setBusy(true);
    setPageError('');
    setNotice('');
    try {
      if (!create.id.trim()) throw new Error('请填写 id');
      if (!create.name.trim()) throw new Error('请填写名称');
      if (!create.prompt.trim()) throw new Error('请填写提示词');
      const params = parseJson(create.paramsText, '参数');
      if (!Array.isArray(params)) throw new Error('参数必须是 JSON 数组');

      await adminApi.createAction({
        id: create.id.trim(),
        name: create.name.trim(),
        description: create.description.trim() || undefined,
        room: create.room,
        params: params as ActionParam[],
        io: { read: splitList(create.read), write: splitList(create.write) },
        ai: null,
        onError: 'stop',
        prompt: create.prompt,
      });
      setNotice(`已创建 ${create.name.trim()}`);
      setCreating(false);
      setCreate(EMPTY_CREATE);
      await reload();
    } catch (error) {
      setPageError(messageOf(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="data-grid">
      <div className="data-tabs">
        <strong style={{ alignSelf: 'center' }}>培训屋</strong>
        <button
          onClick={() => {
            setCreating(true);
            setSelectedId(null);
            setEdit(null);
            setNotice('');
            setPageError('');
          }}
        >
          新建纯提示词 action
        </button>
        <button onClick={() => void reload()}>刷新</button>
      </div>

      {pageError && <p className="error">{pageError}</p>}
      {notice && <p className="muted">{notice}</p>}

      {errors.length > 0 && (
        <div className="action-card">
          <strong>动作库加载错误</strong>
          {errors.map((item) => (
            <p key={item.id} className="error">
              {item.id}: {item.error}
            </p>
          ))}
        </div>
      )}

      {actions.length === 0 && <p className="muted">动作库还是空的，先去新建一个纯提示词 action。</p>}

      <div className="action-list">
        {actions.map((action) => (
          <article
            key={action.id}
            className="action-card"
            style={{ cursor: 'pointer' }}
            onClick={() => openEdit(action)}
          >
            <div className="action-head">
              <strong>{action.name}</strong>
              <span className="room-chip">{ROOMS[action.room as RoomId]?.label ?? action.room}</span>
              <span className={`mode-badge ${action.script ? 'mode-reference' : 'mode-copy'}`}>
                {action.script ? '有脚本' : '纯提示词'}
              </span>
            </div>
            <p className="muted">
              {action.id} · 引用 {action.usage.referenced} 只 · 复制 {action.usage.copied} 只
            </p>
            <p className="muted">
              参数：{action.params.map((param) => param.key).join('、') || '无'} · 读：
              {action.io.read.join('、') || '无'} · 写：{action.io.write.join('、') || '无'}
            </p>
          </article>
        ))}
      </div>

      {creating && (
        <div className="panel-backdrop" onClick={() => setCreating(false)}>
          <aside className="panel" onClick={(event) => event.stopPropagation()}>
            <button className="panel-close" onClick={() => setCreating(false)} title="关上" aria-label="关上" />
            <h2>新建纯提示词 action</h2>
            <p className="muted">只写提示词，不附带脚本。创建后立即可被猫引用。</p>

            <div style={{ display: 'grid', gap: 10, marginTop: 12 }}>
              <label style={fieldStyle}>
                id（小写字母开头，可含数字与短横线）
                <input
                  style={inputStyle}
                  value={create.id}
                  onChange={(event) => setCreate({ ...create, id: event.target.value })}
                  placeholder="daily-news"
                />
              </label>
              <label style={fieldStyle}>
                名称
                <input
                  style={inputStyle}
                  value={create.name}
                  onChange={(event) => setCreate({ ...create, name: event.target.value })}
                />
              </label>
              <label style={fieldStyle}>
                描述
                <input
                  style={inputStyle}
                  value={create.description}
                  onChange={(event) => setCreate({ ...create, description: event.target.value })}
                />
              </label>
              <label style={fieldStyle}>
                房间
                <select
                  style={inputStyle}
                  value={create.room}
                  onChange={(event) => setCreate({ ...create, room: event.target.value as RoomId })}
                >
                  {ROOM_OPTIONS.map((room) => (
                    <option key={room.id} value={room.id}>
                      {room.label}
                    </option>
                  ))}
                </select>
              </label>
              <label style={fieldStyle}>
                参数（JSON 数组）
                <textarea
                  className="prompt-editor"
                  rows={5}
                  style={inputStyle}
                  value={create.paramsText}
                  onChange={(event) => setCreate({ ...create, paramsText: event.target.value })}
                />
              </label>
              <label style={fieldStyle}>
                io.read（逗号分隔）
                <input
                  style={inputStyle}
                  value={create.read}
                  onChange={(event) => setCreate({ ...create, read: event.target.value })}
                />
              </label>
              <label style={fieldStyle}>
                io.write（逗号分隔）
                <input
                  style={inputStyle}
                  value={create.write}
                  onChange={(event) => setCreate({ ...create, write: event.target.value })}
                />
              </label>
              <label style={fieldStyle}>
                提示词
                <textarea
                  className="prompt-editor"
                  rows={8}
                  style={inputStyle}
                  value={create.prompt}
                  onChange={(event) => setCreate({ ...create, prompt: event.target.value })}
                />
              </label>
              <div className="action-buttons">
                <button disabled={busy} onClick={() => void createAction()}>
                  {busy ? '创建中…' : '创建'}
                </button>
              </div>
            </div>
          </aside>
        </div>
      )}

      {selected && edit && (
        <div className="panel-backdrop" onClick={closePanel}>
          <aside className="panel" onClick={(event) => event.stopPropagation()}>
            <button className="panel-close" onClick={closePanel} title="关上" aria-label="关上" />
            <h2>{selected.name}</h2>
            <p className="muted">
              {selected.id} · 引用 {selected.usage.referenced} 只 · 复制 {selected.usage.copied} 只
            </p>

            <div style={{ display: 'grid', gap: 10, marginTop: 12 }}>
              <label style={fieldStyle}>
                名称
                <input
                  style={inputStyle}
                  value={edit.name}
                  onChange={(event) => setEdit({ ...edit, name: event.target.value })}
                />
              </label>
              <label style={fieldStyle}>
                描述
                <input
                  style={inputStyle}
                  value={edit.description}
                  onChange={(event) => setEdit({ ...edit, description: event.target.value })}
                />
              </label>
              <label style={fieldStyle}>
                房间
                <select
                  style={inputStyle}
                  value={edit.room}
                  onChange={(event) => setEdit({ ...edit, room: event.target.value as RoomId })}
                >
                  {ROOM_OPTIONS.map((room) => (
                    <option key={room.id} value={room.id}>
                      {room.label}
                    </option>
                  ))}
                </select>
              </label>
              <label style={fieldStyle}>
                参数（JSON 数组）
                <textarea
                  className="prompt-editor"
                  rows={6}
                  style={inputStyle}
                  value={edit.paramsText}
                  onChange={(event) => setEdit({ ...edit, paramsText: event.target.value })}
                />
              </label>
              <label style={fieldStyle}>
                io.read（逗号分隔）
                <input
                  style={inputStyle}
                  value={edit.read}
                  onChange={(event) => setEdit({ ...edit, read: event.target.value })}
                />
              </label>
              <label style={fieldStyle}>
                io.write（逗号分隔）
                <input
                  style={inputStyle}
                  value={edit.write}
                  onChange={(event) => setEdit({ ...edit, write: event.target.value })}
                />
              </label>
              <label style={fieldStyle}>
                AI 配置（JSON，可为 null）
                <textarea
                  className="prompt-editor"
                  rows={4}
                  style={inputStyle}
                  value={edit.aiText}
                  onChange={(event) => setEdit({ ...edit, aiText: event.target.value })}
                />
              </label>
              <label style={fieldStyle}>
                onError
                <select
                  style={inputStyle}
                  value={edit.onError}
                  onChange={(event) =>
                    setEdit({ ...edit, onError: event.target.value as 'stop' | 'continue' })
                  }
                >
                  <option value="stop">stop（失败即停止）</option>
                  <option value="continue">continue（继续后续 action）</option>
                </select>
              </label>

              {selected.script !== null && (
                <div style={fieldStyle}>
                  脚本（只读）
                  <pre>{selected.script}</pre>
                </div>
              )}

              {selected.prompt !== null && (
                <label style={fieldStyle}>
                  提示词
                  <textarea
                    className="prompt-editor"
                    rows={10}
                    style={inputStyle}
                    value={edit.prompt}
                    onChange={(event) => setEdit({ ...edit, prompt: event.target.value })}
                  />
                </label>
              )}

              <div className="action-buttons">
                <button disabled={busy} onClick={() => void saveAction(selected)}>
                  {busy ? '保存中…' : '保存'}
                </button>
              </div>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
