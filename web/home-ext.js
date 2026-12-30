// mimi-house 的接法：把 /api/stream 的真实猫状态接到 3D 场景。
//
// 页面（从 frontend 同步来的 home-demo.html）本身不含任何站点逻辑，只提供 window.__home
// 这个接入点（契约见 frontend/docs/home-ext-api.md），本文件是宿主侧的接线，同步时不会被覆盖。
//
// 访客零请求：页面加载只跑本地演示剧本，一个 API 都不调（HTML 才能被 CDN 整页缓存）。
// 请求只在用户动作时发生：probe() 探一次会话，connect() 连 SSE，点电视时 tvSource() 取日更。
// 登录后从 ?live=1 / ?tv=1 回来时直接执行对应动作，不再探测。

import { attachLive } from './live.js';
import { attachBoards } from './boards.js';
import { CAT_ROSTER } from './roster.js';
import { describeAgent } from './live-map.js';

const home = window.__home;

// 自己建的猫自己记账：清演示猫时只删「不是我建的」，重连清场不会误删已存在的实时猫。
const mine = new Set();

function createCat(cfg) {
  const spawn = home.freePointInRoom(cfg.roomCode || 'L');
  const cat = home.createCat({ ...cfg, portrait: cfg.portrait || cfg.id, ...spawn });
  if (cat) mine.add(cat);
  return cat;
}

function removeCat(cat) {
  mine.delete(cat);
  home.removeCat(cat);
}

function clearDemoCats() {
  for (const cat of [...home.cats]) if (!mine.has(cat)) home.removeCat(cat);
}

// 首屏就把页面自带的演示猫（橘子/英短/米米/汤圆）换成名册上的六只：
// 访客不登录、不发任何 /api 请求，但屋里跑的和「猫咪小窝 → 名册」必须是同一批猫。
// 名字、职业、立绘全部来自 roster.js（`npm run roster` 从 plugins/builtin 派生，
// 人写的只有 cat-copy.js 里的台词），不会和真名册漂移。
function buildRosterCats() {
  for (const cat of [...home.cats]) home.removeCat(cat);
  mine.clear();
  const created = [];
  for (const profile of CAT_ROSTER) {
    const cat = createCat({
      id: profile.id,
      name: profile.name,
      role: profile.role,
      tint: profile.tint,
      portrait: profile.portrait,
      roomCode: profile.room,
      agent: describeAgent(
        { id: profile.id, cat: { name: profile.name, role: profile.role, breed: profile.breed } },
        null,
        profile,
      ),
    });
    if (cat) created.push(cat);
  }
  return created;
}

// 立绘只在对话题打开时才真正用到，但那时候才开始下载就要等一圈。
// 等首屏 3D 资源落定后再悄悄预热——全是同源静态文件，不碰 /api。
function warmPortraits() {
  const warm = () => {
    for (const profile of CAT_ROSTER) {
      const img = new Image();
      img.src = `./assets/portraits/${profile.portrait}.webp`;
    }
  };
  if ('requestIdleCallback' in window) requestIdleCallback(warm, { timeout: 4000 });
  else setTimeout(warm, 2500);
}

function sendToRoom(cat, code) {
  const goal = home.freePointInRoom(code);
  home.setCatPath(cat, goal, home.logicCtx, home.cats.filter((c) => c !== cat));
}

function setHold(cat, clip) {
  cat.hold = clip || null;
  if (clip) home.setCatAction(cat, clip);
}

// 在底部菜单栏里插入「订阅 / 状态 / 控制台」——页面只留 dock 结构，按钮由宿主决定。
function injectDock() {
  const dock = document.querySelector('#dock');
  if (!dock) return { btn: null, status: null };

  const btn = document.createElement('button');
  btn.className = 'dock-btn';
  btn.id = 'live-btn';
  btn.title = '订阅后接入实时猫状态（访客不发任何请求）';
  btn.textContent = '订阅';

  const status = document.createElement('span');
  status.id = 'live-status';
  status.textContent = '演示模式';
  status.style.cssText =
    'padding:6px 8px;font-size:9px;color:#e8bd72;background:rgba(52,32,24,.9);border:1px dashed rgba(232,189,114,.32);border-radius:2px;white-space:nowrap';

  const admin = document.createElement('a');
  admin.className = 'dock-btn';
  // 注意：/admin/ 根路径已改为重定向回 3D 小屋，控制台入口要落到具体页面。
  admin.href = '/admin/data';
  admin.title = '管理控制台';
  admin.textContent = '控制台';
  admin.style.cssText = 'text-decoration:none;display:inline-flex;align-items:center';

  // 插在分隔线之后、音乐/退出之前，别打乱房间索引。
  const anchor = dock.querySelector('.dock-sep');
  const ref = anchor ? anchor.nextSibling : null;
  dock.insertBefore(admin, ref);
  dock.insertBefore(status, admin);
  dock.insertBefore(btn, status);
  return { btn, status };
}

function boot() {
  const { btn: liveBtn, status: statusEl } = injectDock();

  // 先把屋里的猫换成名册上的六只（纯本地，零请求），再谈实时连接。
  const rosterCats = buildRosterCats();
  warmPortraits();

  // 客厅电视：点开播才发请求；没登录就去登录页，回来带 ?tv=1 自动开机。
  // 面板里的「打开控制台」也由这里注入（页面按约定不含任何宿主 URL）。
  home.tvSource = async () => {
    try {
      const res = await fetch('/api/invest/daily', { credentials: 'same-origin' });
      if (res.status === 401) {
        location.assign('/admin/login?next=' + encodeURIComponent('/?tv=1'));
        return { redirect: true };
      }
      if (!res.ok) return null;
      const data = await res.json();
      const daily = typeof data.body === 'string' ? data.body : '';
      // 同一台电视再叠一周频仓位建议；仍是「点电视才发请求」，失败时只显示日更。
      let position = '';
      try {
        const posRes = await fetch('/api/invest/position', { credentials: 'same-origin' });
        if (posRes.ok) {
          const pos = await posRes.json();
          if (typeof pos.body === 'string') position = pos.body;
        }
      } catch {
        // 仓位快照缺失时电视照常播日更
      }
      // 免责那句留在最后（电视把小字备注给最后一行），仓位建议插在它前面
      const lines = daily.split('\n').filter((s) => s.trim().length > 0);
      const tail = lines.length > 1 && lines[lines.length - 1].startsWith('温度只') ? lines.pop() : '';
      const body = [...lines, position, tail].filter(Boolean).join('\n');
      return body ? { body } : null;
    } catch {
      return null;
    }
  };
  const tvActions = document.querySelector('#tv-actions');
  if (tvActions && !tvActions.querySelector('.tv-admin-link')) {
    const link = document.createElement('a');
    link.className = 'game-btn tv-admin-link';
    link.href = '/admin/data';
    link.textContent = '打开控制台';
    link.style.cssText = 'text-decoration:none;display:inline-block';
    tvActions.insertBefore(link, tvActions.firstChild);
  }

  const live = attachLive({
    createCat,
    removeCat,
    setHold,
    sendToRoom,
    clearDemoCats,
    setStatus: (text, mode) => {
      if (statusEl) {
        statusEl.textContent = text;
        statusEl.style.color = mode === 'live' ? '#a9d18f' : mode === 'warn' ? '#e78b6a' : '#e8bd72';
        statusEl.style.borderStyle = mode === 'guest' ? 'dashed' : 'solid';
      }
      // 只有回到「游客」态才把「订阅」放出来，实时中/重连中不打扰。
      if (liveBtn) liveBtn.style.display = mode === 'guest' ? '' : 'none';
    },
    setViewer: () => {
      if (liveBtn) liveBtn.style.display = 'none';
    },
  });

  // 首屏那六只已经按 agent id 建好了，登记给 live：快照到达时复用同一只猫，
  // 只更新状态与文案，不会在屋里凭空多出第二批同名的猫。
  live.seed(rosterCats);

  // 家具面板：订阅、日报、订报、技能、名册、概览、账本、后台都由它接管。
  // 页面只把 hotspot.action 交过来，拉什么接口、跳不跳登录全在宿主侧。
  const boards = attachBoards();
  home.board = boards;

  // 无头验证与调试用：__home.live 是新入口，__mimiDebug.live 保留给旧脚本。
  window.__home.live = live;
  window.__home.boards = boards;
  if (window.__mimiDebug) {
    window.__mimiDebug.live = live;
    window.__mimiDebug.board = boards;
  }

  // 订阅 = 探测 + 连接：已登录直接连，没登录去登录页，回来带 ?live=1。
  if (liveBtn) {
    liveBtn.addEventListener('click', async () => {
      liveBtn.disabled = true;
      const result = await live.probe();
      liveBtn.disabled = false;
      if (result === 'live') live.connect();
      else location.assign('/admin/login?next=' + encodeURIComponent('/?live=1'));
    });
  }

  // ?live=1 / ?tv=1 / ?board=<action> 只由上面的登录跳转产生：
  // 直接执行对应动作，并把参数从地址栏抹掉。
  const params = new URLSearchParams(location.search);
  if (params.get('live') === '1') {
    history.replaceState(null, '', location.pathname);
    live.connect();
  }
  if (params.get('tv') === '1') {
    history.replaceState(null, '', location.pathname);
    if (window.__mimiDebug && window.__mimiDebug.openTv) window.__mimiDebug.openTv();
  }
  const boardAction = params.get('board');
  if (boardAction) {
    history.replaceState(null, '', location.pathname);
    // 从登录页回来时直接打开刚才点的那件家具；失败就让页面退回信息卡，不弹红字。
    void boards.open(boardAction).catch(() => {});
  }

  return live;
}

if (home) boot();
else console.warn('缺少 window.__home：页面与 home-ext.js 版本不匹配，先跑 scripts/sync-web');
