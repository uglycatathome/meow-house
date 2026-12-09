// 把 /api/stream 的真实猫状态接到 3D 场景。
//
// 访客零请求：页面加载只跑本地演示剧本，一个 API 都不调（HTML 才能被 CDN 整页缓存，
// VM 成本只跟登录用户数挂钩）。请求只在用户点「订阅」时发生：
//   probe()  → 一次 /api/auth/me，判断有没有会话（结果缓存，重复点击不多发）
//   connect() → 连 /api/stream（登录后从 ?live=1 回来时直接走这步，不再探测）
// 首帧 snapshot 到达后清掉演示猫，按真实 agent 生成猫，之后 agent.state 增量更新。
//
// 连接管理：标签页隐藏时断开、恢复时重连；错误按 1s/2s/4s… 上限 30s 指数退避。

import { FALLBACK_PORTRAIT, profileFor } from './cat-roster.js';
import { clipFor, describeAgent, isStationary, roomCodeFor } from './live-map.js';

const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30000;
// 连续失败上限：会话失效（401）时 EventSource 不会自己放弃，别让它按 30s 一直敲。
const MAX_RETRIES = 5;

export function attachLive(bridge, deps = {}) {
  const fetchMe = deps.fetchMe ?? (() => fetch('/api/auth/me', { credentials: 'same-origin' }));
  const openStream = deps.openStream ?? (() => new EventSource('/api/stream'));
  const doc = deps.doc ?? (typeof document === 'undefined' ? null : document);
  const timers = deps.timers ?? {
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (id) => clearTimeout(id),
  };

  const byAgent = new Map();
  let source = null;
  let probePromise = null;
  let probed = null; // 'live' 才缓存；客人下次点订阅还会再探一次
  let desired = false; // 用户/URL 表达了「要实时」，隐藏页恢复时据此重连
  let everOpened = false;
  let retries = 0;
  let retryTimer = null;
  let visibilityBound = false;

  function setStatus(text, mode) {
    bridge.setStatus?.(text, mode);
  }

  function createFromAgent(agent) {
    const meta = agent.cat ?? {};
    const profile = profileFor(agent.id);
    return bridge.createCat({
      id: agent.id,
      name: meta.name ?? profile?.name ?? agent.id,
      role: meta.role ?? profile?.role ?? '住客',
      tint: meta.palette?.coat ?? profile?.tint ?? '#c9b28d',
      // 立绘按 agent id 取，不按数组下标轮换：否则换一只猫上线，所有猫的脸都会错位。
      portrait: profile?.portrait ?? FALLBACK_PORTRAIT,
      liveAgent: agent.id,
      roomCode: roomCodeFor(agent.runtime?.room),
    });
  }

  function applyRuntime(cat, runtime) {
    const state = runtime?.state ?? 'idle';
    const code = roomCodeFor(runtime?.room);
    if (cat.liveRoom !== code) {
      cat.liveRoom = code;
      bridge.sendToRoom(cat, code);
    }
    if (isStationary(state)) bridge.setHold(cat, clipFor(state));
    else bridge.setHold(cat, null);
  }

  /** 首屏已经按名册建好了 3D 猫：登记进来，快照到达时复用同一只，不要再建一遍。 */
  function seed(cats) {
    for (const cat of cats ?? []) if (cat?.id) byAgent.set(cat.id, cat);
    return byAgent.size;
  }

  function upsert(agent) {
    const profile = profileFor(agent.id);
    let cat = byAgent.get(agent.id);
    if (!cat) {
      cat = createFromAgent(agent);
      if (!cat) return null;
      byAgent.set(agent.id, cat);
    }
    const name = agent.cat?.name ?? profile?.name ?? cat.name;
    if (name !== cat.name) {
      cat.name = name;
      if (cat.nameplate) cat.nameplate.textContent = name;
    }
    const role = agent.cat?.role ?? profile?.role;
    if (role) cat.role = role;
    if (profile && cat.portrait !== profile.portrait) cat.portrait = profile.portrait;
    cat.agent = describeAgent(agent, agent.runtime, profile);
    applyRuntime(cat, agent.runtime);
    return cat;
  }

  function applySnapshot(payload, options = {}) {
    const agents = Array.isArray(payload?.agents) ? payload.agents : [];
    if (options.replace) bridge.clearDemoCats?.();
    agents.forEach((agent) => upsert(agent));
    const alive = new Set(agents.map((agent) => agent.id));
    for (const [id, cat] of [...byAgent]) {
      if (alive.has(id)) continue;
      bridge.removeCat(cat);
      byAgent.delete(id);
    }
    setStatus(`${agents.length} 只猫在线`, 'live');
    return agents.length;
  }

  function applyState(payload) {
    const id = payload?.agentId;
    if (!id) return;
    const cat = byAgent.get(id);
    if (!cat) return;
    cat.agent = describeAgent(
      { id, cat: { name: cat.name, role: cat.role } },
      { state: payload.state, room: payload.room, lastRunAt: payload.lastRunAt, consecutiveFailures: payload.consecutiveFailures },
      profileFor(id),
    );
    applyRuntime(cat, payload);
  }

  // ── 探测：只有用户动作才调，结果缓存；返回 'live' | 'guest' ──────────────
  async function probe() {
    if (probed === 'live') return 'live';
    if (!probePromise) {
      probePromise = (async () => {
        try {
          const response = await fetchMe();
          if (!response.ok) {
            setStatus('演示模式', 'guest');
            return 'guest';
          }
          const me = await response.json();
          bridge.setViewer?.(me);
          probed = 'live';
          return 'live';
        } catch {
          setStatus('演示模式', 'guest');
          return 'guest';
        } finally {
          probePromise = null;
        }
      })();
    }
    return probePromise;
  }

  // ── 连接管理 ────────────────────────────────────────────────────────────
  function isHidden() {
    return doc?.visibilityState === 'hidden';
  }

  function closeSource() {
    if (!source) return;
    const src = source;
    // 先解引用再关：关掉时若还派发 error，监听器会因为 source !== src 而忽略它。
    source = null;
    try {
      src.close();
    } catch {
      /* 已关闭 */
    }
  }

  function clearRetry() {
    if (retryTimer === null) return;
    timers.clear(retryTimer);
    retryTimer = null;
  }

  function openSource() {
    closeSource();
    clearRetry();
    const src = openStream();
    source = src;
    src.addEventListener('open', () => {
      everOpened = true;
      retries = 0;
      setStatus('实时连接', 'live');
    });
    src.addEventListener('snapshot', (event) => {
      try {
        applySnapshot(JSON.parse(event.data).data, { replace: true });
      } catch (error) {
        console.warn('快照解析失败', error);
      }
    });
    src.addEventListener('agent.state', (event) => {
      try {
        applyState(JSON.parse(event.data).data);
      } catch (error) {
        console.warn('状态事件解析失败', error);
      }
    });
    src.addEventListener('error', () => {
      if (source !== src) return; // 已经关掉的旧连接，别重复排期
      scheduleRetry();
    });
  }

  function scheduleRetry() {
    closeSource();
    clearRetry();
    if (!desired) return;
    // 从没连通过就是没会话（或会话过期），退避几次就退回演示模式，让「订阅」按钮重新可点；
    // 连通过再断（服务重启、网络抖动）就一直按上限 30s 重试。
    if (!everOpened && retries >= MAX_RETRIES) {
      desired = false;
      setStatus('演示模式', 'guest');
      return;
    }
    const delay = Math.min(RETRY_BASE_MS * 2 ** retries, RETRY_MAX_MS);
    retries += 1;
    setStatus(`连接中断，${Math.round(delay / 1000)}s 后重试`, 'warn');
    retryTimer = timers.set(() => {
      retryTimer = null;
      if (!desired || isHidden()) return;
      openSource();
    }, delay);
  }

  function bindVisibility() {
    if (visibilityBound || !doc) return;
    visibilityBound = true;
    doc.addEventListener('visibilitychange', () => {
      if (isHidden()) {
        if (!source && retryTimer === null) return;
        closeSource();
        clearRetry();
        retries = 0;
        if (desired) setStatus('已暂停（标签页隐藏）', 'warn');
        return;
      }
      if (!desired || source) return;
      retries = 0;
      openSource();
    });
  }

  function connect() {
    desired = true;
    bindVisibility();
    if (source || retryTimer !== null || isHidden()) return; // 隐藏时不连，等恢复
    retries = 0;
    setStatus('连接中…', 'warn');
    openSource();
  }

  function stop() {
    desired = false;
    clearRetry();
    closeSource();
    retries = 0;
    setStatus('演示模式', 'guest');
  }

  // 供无头验证读取内部状态，不参与渲染。
  function status() {
    return { probed, desired, connected: !!source, retries, everOpened };
  }

  return { probe, connect, stop, status, seed, applySnapshot, applyState, cats: () => [...byAgent.values()] };
}
