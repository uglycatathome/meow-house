// 家具面板：把 3D 小屋里的家具接到后台功能上。
//
// 分工：
// - 页面（home-demo.html）只负责「点了哪件家具、action 是什么」，把动作交给 window.__home.board；
// - 本文件是宿主侧实现：拉接口、渲染面板、处理表单、401 跳登录；
// - 样式在 boards.css，注入方式见 ensure()。
//
// 访客零请求：面板只在用户点家具时才创建 DOM、才发请求。音乐面板一个请求都不发。

import { ROOM_LABEL, STATE_LABEL } from './live-map.js';

const DELIVERER_LABEL = {
  smtp: '邮箱',
  serverchan: '微信（Server酱）',
  webhook: 'Webhook',
  dev: '开发钩子',
};

const DELIVER_STATUS = {
  sent: { label: '已送达', tone: 'ok' },
  pending: { label: '待投递', tone: 'warn' },
  sending: { label: '投递中', tone: 'warn' },
  failed: { label: '投递失败', tone: 'bad' },
};

const RUN_STATUS = {
  success: { label: '成功', tone: 'ok' },
  failed: { label: '失败', tone: 'bad' },
  timeout: { label: '超时', tone: 'bad' },
  skipped: { label: '跳过', tone: 'warn' },
};

/**
 * 面板 iframe 能请宿主代取的只读接口。
 *
 * 面板是第三方代码，在 `sandbox="allow-scripts"` 里跑（没有同源权限），
 * 所以拿不到 cookie、也不会自己去调 /api——只能发 postMessage，由宿主带会话代取。
 * **这里只放只读接口**：加一个写接口，等于给所有已装面板一个改配置的后门。
 */
const PANEL_API_PREFIXES = [
  '/api/health',
  '/api/roster',
  '/api/agents',
  '/api/home/skills',
  '/api/home/overview',
  '/api/admin/logs',
];

// ── 面板目录 ────────────────────────────────────────────────────────────
// auth: none=不用登录 / user=登录可见 / admin=只有管理员
const BOARDS = {
  music: {
    title: '老式留声机',
    tag: '背景音乐',
    kind: 'data',
    sub: '屋里放的是程序现场合成的五声音阶，没有音频文件，所以不用等加载。换唱片、调音量、静音都在这儿。',
    auth: 'none',
    loading: '',
    render: renderMusic,
  },
  mailbox: {
    title: '玄关信箱',
    tag: '用户订阅',
    kind: 'config',
    sub: '信从这里进出：改收件地址、挑要收的几类、看上一封什么时候送到。',
    auth: 'user',
    loading: '正在掏信箱…',
    render: renderMailbox,
  },
  digest: {
    title: '家庭长餐桌',
    tag: '每日日报',
    kind: 'data',
    wide: true,
    sub: '每天 04:30 编好，按你设在「配置 → 站点」的投递时刻送出。桌上这份就是最新一期，坐下慢慢读。',
    auth: 'user',
    loading: '正在摊开今天的日报…',
    render: renderDigest,
  },
  newsdesk: {
    title: '读报写字桌',
    tag: '订报',
    kind: 'config',
    wide: true,
    sub: '订哪些源、几点送到，从这里改。关掉的源不再抓取，下一期日报就不含它。',
    auth: 'admin',
    loading: '正在翻订阅簿…',
    render: renderNewsdesk,
  },
  skills: {
    title: '技能书架',
    tag: '猫咪技能',
    kind: 'config',
    wide: true,
    sub: '每只猫挂着几本技能手记：引用的是动作库里的原件，副本是它自己改过的版本。',
    auth: 'admin',
    loading: '正在抽出技能手记…',
    render: renderSkills,
  },
  cats: {
    title: '猫咪小窝',
    tag: '猫咪名册',
    kind: 'data',
    sub: '谁在哪个房间、上次什么时候出勤、有没有连败，一页看完。',
    auth: 'user',
    loading: '正在清点猫咪…',
    render: renderCats,
  },
  overview: {
    title: '花房茶桌',
    tag: '系统概览',
    kind: 'data',
    sub: '今天跑了多少次、有没有翻车、哪只猫最费 token，一杯茶的时间看完。',
    auth: 'admin',
    loading: '正在烧水、顺便点点账…',
    render: renderOverview,
  },
  ledger: {
    title: '老账房',
    tag: '收支账',
    kind: 'config',
    sub: '这个月烧了多少 token、服务器每月多少钱。月租要人填一次，填完就记在这儿。',
    auth: 'admin',
    loading: '正在翻开账本…',
    render: renderLedger,
  },
  admin: {
    title: '管家钥匙柜',
    tag: '管理后台',
    kind: 'config',
    sub: '每间屋子一把钥匙：数据、订阅、培训、配置。点进去就是对应的控制台页面。',
    auth: 'admin',
    loading: '',
    render: renderAdmin,
  },
};

// ── DOM 小工具 ──────────────────────────────────────────────────────────
function h(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function num(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return n.toLocaleString('zh-CN');
}

/** 大数字用「万 / 亿」，统计格里才放得下，也不会一眼数错零。 */
function compact(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value ?? '—');
  const abs = Math.abs(n);
  if (abs >= 1e8) return (n / 1e8).toFixed(2).replace(/\.?0+$/, '') + '亿';
  if (abs >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, '') + '万';
  return n.toLocaleString('zh-CN');
}

function fmtTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function ago(iso) {
  if (!iso) return '还没跑过';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '时间不明';
  const diff = Date.now() - date.getTime();
  if (diff < 0) return `${fmtTime(iso)} 起`;
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return fmtTime(iso);
}

function roomLabel(room) {
  return ROOM_LABEL[room] ?? '屋里';
}

// ── 极简 markdown：只认日报里真会用到的几种记号 ────────────────────────
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function inline(text) {
  return escapeHtml(text)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer noopener">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<strong>$1</strong>');
}

/** 把日报正文渲染成 DOM：标题/列表/引用/链接，其余按段落。 */
function renderMarkdown(source, container) {
  const lines = String(source ?? '').replace(/\r\n/g, '\n').split('\n');
  let list = null;
  let listTag = '';
  const flush = () => { if (list) { container.appendChild(list); list = null; listTag = ''; } };
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) { flush(); continue; }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const level = heading[1].length;
      container.appendChild(h(level <= 2 ? 'h3' : 'h4', null, heading[2].trim()));
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line.trim());
    if (quote) {
      flush();
      const block = h('div', 'fp-quote');
      block.innerHTML = inline(quote[1]);
      container.appendChild(block);
      continue;
    }
    const item = /^([-*]|\d+[.)])\s+(.*)$/.exec(line.trim());
    if (item) {
      const tag = /\d/.test(item[1]) ? 'ol' : 'ul';
      if (!list || listTag !== tag) { flush(); list = h(tag); listTag = tag; }
      const li = h('li');
      li.innerHTML = inline(item[2]);
      list.appendChild(li);
      continue;
    }
    flush();
    const p = h('div');
    p.innerHTML = inline(line);
    container.appendChild(p);
  }
  flush();
}

// ── 面板外壳 ────────────────────────────────────────────────────────────
function ensurePanel() {
  let panel = document.getElementById('furn-panel');
  if (panel) return panel;

  if (!document.querySelector('link[data-boards-style]')) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = './boards.css';
    link.dataset.boardsStyle = '1';
    document.head.appendChild(link);
  }

  panel = h('div');
  panel.id = 'furn-panel';
  const box = h('div', 'fp-box');
  const head = h('div', 'fp-head');
  const title = h('h2', 'fp-title');
  title.id = 'fp-title';
  const tag = h('span', 'fp-tag');
  tag.id = 'fp-tag';
  head.append(title, tag);
  const sub = h('p', 'fp-sub');
  sub.id = 'fp-sub';
  const body = h('div', 'fp-body');
  body.id = 'fp-body';
  const actions = h('div', 'fp-actions');
  actions.id = 'fp-actions';
  box.append(head, sub, body, actions);
  panel.appendChild(box);

  const host = document.getElementById('ui') ?? document.body;
  host.appendChild(panel);
  return panel;
}

/** 一次面板打开期间的状态容器；每次 open 都换新的，避免上一块面板的回调污染下一块。 */
function createView(spec) {
  const panel = ensurePanel();
  document.getElementById('fp-title').textContent = spec.title;
  const tagEl = document.getElementById('fp-tag');
  tagEl.textContent = spec.tag;
  tagEl.dataset.kind = spec.kind ?? 'data';
  document.getElementById('fp-sub').textContent = spec.sub;
  const body = document.getElementById('fp-body');
  const actions = document.getElementById('fp-actions');
  body.innerHTML = '';
  actions.innerHTML = '';

  const view = {
    body,
    actions,
    panel,
    spec,
    me: null,
    alive: true,
    /** 底部按钮：关闭按钮固定在面板右上角，不再占用底部位置。 */
    action(el) {
      actions.appendChild(el);
      return el;
    },
    button(label, opts = {}) {
      if (opts.href) {
        const a = h('a', 'fp-btn' + (opts.variant ? ' ' + opts.variant : ''), label);
        a.href = opts.href;
        if (opts.title) a.title = opts.title;
        if (opts.target) { a.target = opts.target; a.rel = 'noreferrer'; }
        return view.action(a);
      }
      const b = h('button', 'fp-btn' + (opts.variant ? ' ' + opts.variant : ''), label);
      b.type = 'button';
      if (opts.title) b.title = opts.title;
      if (opts.onClick) b.addEventListener('click', opts.onClick);
      return view.action(b);
    },
    section(title, hint) {
      const sec = h('div', 'fp-sec');
      const head = h('div', 'fp-sec-h');
      head.appendChild(h('span', null, title));
      if (hint) head.appendChild(h('i', null, hint));
      sec.appendChild(head);
      body.appendChild(sec);
      return sec;
    },
    row({ title, meta, right, tone = '', dim = false } = {}) {
      const row = h('div', 'fp-row' + (dim ? ' is-dim' : ''));
      const left = h('div');
      left.appendChild(h('b', null, title));
      if (meta) left.appendChild(h('small', null, meta));
      row.appendChild(left);
      const rightBox = h('div', 'fp-right');
      if (right) rightBox.appendChild(right);
      if (tone) {
        const dot = h('i', 'fp-dot ' + tone);
        rightBox.insertBefore(dot, rightBox.firstChild);
      }
      row.appendChild(rightBox);
      return row;
    },
    stats(items, cols = items.length) {
      const grid = h('div', 'fp-stats' + (cols === 2 ? ' cols-2' : cols === 3 ? ' cols-3' : ''));
      for (const item of items) {
        const cell = h('div', 'fp-stat' + (item.tone ? ' ' + item.tone : '') + (item.small ? ' text' : ''));
        cell.appendChild(h('i', null, item.label));
        const value = h('b', null, item.value);
        if (item.unit) value.appendChild(h('small', null, item.unit));
        cell.appendChild(value);
        grid.appendChild(cell);
      }
      return grid;
    },
    text(source) {
      const box = h('div', 'fp-text');
      renderMarkdown(source, box);
      return box;
    },
    empty(title, text) {
      const box = h('div', 'fp-empty');
      box.appendChild(h('b', null, title));
      if (text) box.appendChild(document.createTextNode(text));
      return box;
    },
    note(text, kind = '') {
      return h('div', 'fp-note' + (kind ? ' ' + kind : ''), text);
    },
    field(label, hint) {
      const wrap = h('div', 'fp-field');
      const lab = h('label');
      lab.appendChild(h('span', null, label));
      if (hint) lab.appendChild(h('i', null, hint));
      wrap.appendChild(lab);
      body.appendChild(wrap);
      return { wrap, control: wrap };
    },
    loading(text) {
      body.innerHTML = '';
      actions.innerHTML = '';
      view.closeButton();
      if (text) body.appendChild(view.empty('稍等', text));
    },
    error(err) {
      body.innerHTML = '';
      const message = err && err.code === 403 ? '这间屋子只有管家能进。' : '信号不好，没取到数据。';
      body.appendChild(view.empty(message, err && err.message ? err.message : ''));
      const retry = view.button('再试一次', { variant: 'ghost' });
      retry.addEventListener('click', () => {
        if (view.retry) view.retry();
      });
    },
    gate(me) {
      body.innerHTML = '';
      body.appendChild(view.empty(
        '只有管家能进这间屋子',
        `${me && me.display_name ? me.display_name : '当前账号'}是成员，换管理员的账号再开这扇门。`,
      ));
      view.button('换账号登录', { href: loginUrl(view.spec.action), variant: 'ghost' });
      view.button('回控制台', { href: '/admin/data' });
    },
    closeButton() {
      const existing = panel.querySelector('.fp-close');
      if (existing) return existing;
      const b = h('button', 'fp-btn ghost fp-close');
      b.type = 'button';
      b.title = '关上';
      b.setAttribute('aria-label', '关上');
      b.dataset.close = '1';
      b.addEventListener('click', () => close());
      // 和电视 / 作息表 / 信息卡一致：关闭按钮挂在面板抬头右侧。
      panel.querySelector('.fp-head').appendChild(b);
      return b;
    },
  };
  view.retry = null;
  view.closeButton();
  return view;
}

// ── 会话与请求 ──────────────────────────────────────────────────────────
let cachedMe = null;
let mePromise = null;

function session(force = false) {
  if (force) { cachedMe = null; mePromise = null; }
  if (cachedMe) return Promise.resolve(cachedMe);
  if (!mePromise) {
    mePromise = fetch('/api/auth/me', { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((me) => { cachedMe = me; return me; })
      .catch(() => null)
      .finally(() => { mePromise = null; });
  }
  return mePromise;
}

function loginUrl(action) {
  const next = '/?board=' + encodeURIComponent(action);
  return '/admin/login?next=' + encodeURIComponent(next);
}

async function getJson(url) {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (res.status === 401) {
    const err = new Error('登录已过期');
    err.code = 401;
    throw err;
  }
  if (!res.ok) {
    const err = new Error('HTTP ' + res.status);
    err.code = res.status;
    throw err;
  }
  return res.json();
}

async function sendJson(url, method, payload) {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (res.status === 401) {
    const err = new Error('登录已过期');
    err.code = 401;
    throw err;
  }
  if (!res.ok) {
    let message = 'HTTP ' + res.status;
    try {
      const data = await res.json();
      if (data && data.error) message = data.error;
    } catch {
      // 保留状态码
    }
    const err = new Error(message);
    err.code = res.status;
    throw err;
  }
  return res.json().catch(() => ({}));
}

// ── 面板打开/关闭 ───────────────────────────────────────────────────────
let currentAction = null;
let generation = 0;
let view = null;

function close() {
  currentAction = null;
  generation += 1;
  if (view) view.alive = false;
  const panel = document.getElementById('furn-panel');
  if (panel) panel.classList.remove('show');
}

function redirectToLogin(action) {
  close();
  location.assign(loginUrl(action));
}

/** 返回 Promise：页面那边会 catch 住失败并退回信息卡。 */
async function open(action, hotspot) {
  const spec = BOARDS[action];
  if (!spec) return false;

  const gen = ++generation;
  currentAction = action;
  view = createView({ ...spec, action, hotspot });
  const panel = view.panel;
  panel.classList.toggle('fp-wide', Boolean(spec.wide));
  panel.classList.add('show');
  panel.querySelector('.fp-box').scrollTop = 0;

  const stale = () => gen !== generation || !view.alive;
  const ctx = { stale, gen };

  view.retry = () => { if (!stale()) void open(action, hotspot); };

  if (spec.auth !== 'none') {
    view.loading(spec.loading || '正在核对钥匙…');
    const me = await session();
    if (stale()) return true;
    if (!me) { redirectToLogin(action); return true; }
    if (spec.auth === 'admin' && me.role !== 'admin') { view.gate(me); return true; }
    view.me = me;
  }

  if (spec.loading) view.loading(spec.loading);
  else { view.body.innerHTML = ''; }

  try {
    await spec.render(view, ctx);
  } catch (err) {
    if (stale()) return true;
    if (err && err.code === 401) { cachedMe = null; redirectToLogin(action); return true; }
    view.error(err);
  }
  return true;
}

// ── 各个面板 ────────────────────────────────────────────────────────────

function renderMusic(view) {
  const music = window.__home && window.__home.music;
  view.body.innerHTML = '';
  if (!music) {
    view.body.appendChild(view.empty('留声机没转起来', '页面的音频模块没加载成功，刷新一次再开。'));
    return;
  }

  let state = music.state();
  const sec = view.section('唱机', `${state.index + 1} / ${state.count}`);
  const disc = h('div', 'fp-disc');
  const art = h('div', 'fp-disc-art');
  const info = h('div', 'fp-disc-info');
  const name = h('div', 'fp-disc-name');
  const mood = h('div', 'fp-disc-mood');
  const bar = h('div', 'fp-disc-bar');

  const playBtn = h('button', 'fp-btn small', '播放');
  playBtn.type = 'button';
  const prevBtn = h('button', 'fp-btn ghost small', '◀ 上一张');
  prevBtn.type = 'button';
  const nextBtn = h('button', 'fp-btn ghost small', '下一张 ▶');
  nextBtn.type = 'button';
  const muteBtn = h('button', 'fp-btn ghost small', '静音');
  muteBtn.type = 'button';

  // 按钮条单独占一行（栅格里的 bar 区），不挤在名字右边——四个按钮在窄屏上一个都不会掉行
  bar.append(prevBtn, playBtn, nextBtn, muteBtn);
  info.append(name, mood);
  disc.append(art, info, bar);
  sec.appendChild(disc);
  sec.appendChild(view.note('这一屋子的声音是现场合成的，切歌只是换音阶和节奏，不下载任何音频。'));

  const volWrap = view.field('音量', '拉到 0 就和静音一样');
  const vol = h('input');
  vol.type = 'range';
  vol.min = '0';
  vol.max = '100';
  vol.step = '1';
  vol.value = String(Math.round(state.volume * 100));
  vol.addEventListener('input', () => {
    state = music.setVolume(Number(vol.value) / 100);
    paint();
  });
  volWrap.wrap.appendChild(vol);

  const listSec = view.section('唱片架', '点一行就换这张');
  const list = h('div');
  listSec.appendChild(list);

  function paint() {
    name.textContent = state.name;
    mood.textContent = state.mood;
    disc.classList.toggle('spinning', state.on && !state.muted);
    playBtn.textContent = state.on ? '⏸ 暂停' : '▶ 播放';
    muteBtn.textContent = state.muted ? '取消静音' : '静音';
    muteBtn.classList.toggle('wine', state.muted);
    list.innerHTML = '';
    for (const track of state.tracks) {
      const active = track.index === state.index;
      const chip = h('span', 'fp-chip' + (active ? ' ok' : ''), active ? '在放' : '换这张');
      const row = view.row({
        title: track.name,
        meta: track.mood,
        right: chip,
        dim: !active,
        tone: active && state.on ? 'ok' : '',
      });
      row.style.cursor = 'pointer';
      row.addEventListener('click', () => {
        state = music.select(track.index);
        if (state.on) music.play();
        state = music.state();
        paint();
      });
      list.appendChild(row);
    }
  }

  playBtn.addEventListener('click', () => { state = music.toggle(); paint(); });
  prevBtn.addEventListener('click', () => { state = music.prev(); if (state.on) music.play(); state = music.state(); paint(); });
  nextBtn.addEventListener('click', () => { state = music.next(); if (state.on) music.play(); state = music.state(); paint(); });
  muteBtn.addEventListener('click', () => { state = music.mute(!state.muted); paint(); });

  paint();
  view.body.appendChild(view.note(`现在：${state.on ? (state.muted ? '在放，但静音了' : '在放') : '停着'}。关掉面板音乐也不会停，想安静就点静音。`));
}

async function renderMailbox(view) {
  const [options, me] = await Promise.all([
    getJson('/api/subscription-options'),
    getJson('/api/subscriptions/me').catch(() => null),
  ]);

  const channels = Array.isArray(options.channels) ? options.channels : [];
  const deliverers = Array.isArray(options.deliverers) ? options.deliverers : [];
  const sub = me ?? options.subscription ?? null;
  const form = {
    enabled: sub ? sub.enabled !== false : true,
    channels: sub && Array.isArray(sub.channels) ? [...sub.channels] : channels.map((c) => c.id),
    profile: sub?.profile ?? '',
    deliverer: sub?.deliverer ?? deliverers[0]?.id ?? '',
    target: sub?.target ?? '',
    maxItemsPerChannel: sub?.maxItemsPerChannel ?? 5,
    maxItemsTotal: sub?.maxItemsTotal ?? 8,
  };
  const lastDelivery = me?.lastDelivery ?? null;

  view.body.innerHTML = '';

  // 1. 收件地址 + 渠道
  const addr = view.section('信送到哪儿', sub ? '已有一份订阅' : '还没有订阅');
  const targetWrap = view.field('收件地址', form.deliverer === 'smtp' ? '邮箱' : '这个渠道的收件标记');
  const target = h('input');
  target.type = 'email';
  target.placeholder = 'you@example.com';
  target.value = form.target;
  target.addEventListener('input', () => { form.target = target.value.trim(); });
  addr.appendChild(targetWrap.wrap);
  targetWrap.wrap.appendChild(target);

  if (deliverers.length > 1) {
    const dw = view.field('走哪个渠道', '');
    const select = h('select');
    for (const item of deliverers) {
      const opt = h('option', null, `${DELIVERER_LABEL[item.type] ?? item.type} · ${item.id}`);
      opt.value = item.id;
      if (item.id === form.deliverer) opt.selected = true;
      select.appendChild(opt);
    }
    select.addEventListener('change', () => {
      form.deliverer = select.value;
      const type = deliverers.find((d) => d.id === form.deliverer)?.type;
      target.type = type === 'smtp' ? 'email' : 'text';
    });
    dw.wrap.appendChild(select);
  } else if (deliverers[0]) {
    form.deliverer = deliverers[0].id;
    addr.appendChild(view.note(`发送渠道：${DELIVERER_LABEL[deliverers[0].type] ?? deliverers[0].type}（只有这一个可用）`));
  } else {
    addr.appendChild(view.note('没有可用的发送渠道，先去配置屋加一个（微信或邮箱）。', 'err'));
  }

  // 2. 收哪几类
  const catSec = view.section('要收哪几类', '至少选一类');
  const opts = h('div', 'fp-opts');
  for (const channel of channels) {
    const on = form.channels.includes(channel.id);
    const btn = h('button', 'fp-opt' + (on ? ' on' : ''));
    btn.type = 'button';
    btn.appendChild(document.createTextNode(channel.title));
    if (channel.sendAt) btn.appendChild(h('small', null, channel.sendAt));
    btn.addEventListener('click', () => {
      const idx = form.channels.indexOf(channel.id);
      if (idx >= 0) form.channels.splice(idx, 1);
      else form.channels.push(channel.id);
      btn.classList.toggle('on', form.channels.includes(channel.id));
    });
    opts.appendChild(btn);
  }
  catSec.appendChild(opts);

  // 3. 送达时间（频道统一设定，只读）
  const timeSec = view.section('什么时候送到', '由频道的作息决定');
  const chosen = channels.filter((c) => form.channels.includes(c.id));
  if (chosen.length === 0) {
    timeSec.appendChild(view.note('还没选任何一类。', 'err'));
  } else {
    for (const channel of chosen) {
      timeSec.appendChild(view.row({
        title: channel.title,
        meta: channel.description || '按订阅者的具体情况定制',
        right: h('span', 'fp-chip mono', channel.sendAt || '时间未设'),
      }));
    }
  }
  timeSec.appendChild(view.note('送达时间是整户统一的，要改点「去配置屋」改频道作息，改完记得同步邮差的 cron。'));

  // 4. 个人情况
  const profileSec = view.section('你的近况（选填）', '填了按这段定制建议，留空则按通用口味');
  const profileWrap = view.field('写几句就行', `${form.profile.length}/2000`);
  const profile = h('textarea');
  profile.value = form.profile;
  profile.placeholder = '例：在创业做企业服务，同时关注 A 股红利与 AI 工具，想每天看到能直接执行的建议。';
  profile.addEventListener('input', () => {
    form.profile = profile.value.slice(0, 2000);
    profileWrap.wrap.querySelector('i').textContent = `${form.profile.length}/2000`;
  });
  profileSec.appendChild(profileWrap.wrap);
  profileWrap.wrap.appendChild(profile);

  // 5. 开关
  const switchSec = view.section('投递开关', '');
  const enabledRow = view.row({
    title: '每天按时投递',
    meta: form.enabled ? '开着：到点就发' : '关着：留着这份订阅但不发',
  });
  const toggle = h('button', 'fp-toggle' + (form.enabled ? ' on' : ''));
  toggle.type = 'button';
  toggle.title = form.enabled ? '点一下暂停投递' : '点一下恢复投递';
  toggle.addEventListener('click', () => {
    form.enabled = !form.enabled;
    toggle.classList.toggle('on', form.enabled);
    enabledRow.querySelector('small').textContent = form.enabled ? '开着：到点就发' : '关着：留着这份订阅但不发';
  });
  enabledRow.querySelector('.fp-right').appendChild(toggle);
  switchSec.appendChild(enabledRow);

  // 6. 上一封
  const lastSec = view.section('上一封', '');
  if (lastDelivery) {
    const info = DELIVER_STATUS[lastDelivery.status] ?? { label: lastDelivery.status, tone: '' };
    lastSec.appendChild(view.row({
      title: `${lastDelivery.id}`,
      meta: `${fmtTime(lastDelivery.at)}${lastDelivery.error ? ' · ' + lastDelivery.error : ''}`,
      right: h('span', 'fp-chip ' + info.tone, info.label),
      tone: info.tone,
    }));
  } else {
    lastSec.appendChild(view.note('还没有投递记录。下次日报生成后会从这里入队。'));
  }

  const msg = view.note('');
  view.body.appendChild(msg);

  const save = view.button('存进信箱', {
    onClick: async () => {
      msg.className = 'fp-note';
      msg.textContent = '';
      if (form.channels.length === 0) { msg.className = 'fp-note err'; msg.textContent = '至少选一类要收的。'; return; }
      if (!form.deliverer) { msg.className = 'fp-note err'; msg.textContent = '还没有可用的发送渠道。'; return; }
      if (!form.target) { msg.className = 'fp-note err'; msg.textContent = '收件地址不能空着。'; return; }
      const type = deliverers.find((d) => d.id === form.deliverer)?.type;
      if (type === 'smtp' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.target)) {
        msg.className = 'fp-note err';
        msg.textContent = '走邮箱的话，地址要写成 you@example.com。';
        return;
      }
      save.disabled = true;
      save.textContent = '正在送…';
      try {
        await sendJson('/api/subscriptions/me', 'PUT', form);
        msg.className = 'fp-note ok';
        msg.textContent = `已存好：${form.channels.length} 类，送到 ${form.target}。`;
      } catch (err) {
        msg.className = 'fp-note err';
        msg.textContent = '没存上：' + (err.message || '再试一次');
      } finally {
        save.disabled = false;
        save.textContent = '存进信箱';
      }
    },
  });
  save.classList.add('wine');
  view.button('去配置屋', { href: '/admin/subscriptions', variant: 'ghost' });
}

async function renderDigest(view) {
  const data = await getJson('/api/home/digest');
  const digest = data.digest;
  view.body.innerHTML = '';
  if (!digest) {
    view.body.appendChild(view.empty(
      '桌上还空着',
      '今天这期还没编好（04:30 出稿，之后按你设的投递时刻送出）。先去忙别的，晚点再来翻。',
    ));
    view.button('去数据屋', { href: '/admin/data', variant: 'ghost' });
    return;
  }

  const status = DELIVER_STATUS[digest.status] ?? { label: digest.status || '未知', tone: '' };
  const grid = view.stats([
    { label: '期号', value: digest.date || '未标注', small: true },
    { label: '条数', value: num(digest.itemCount), unit: '条' },
    { label: '计划送达', value: fmtTime(digest.deliverAt), small: true },
    { label: '状态', value: status.label, small: true, tone: status.tone === 'bad' ? 'bad' : status.tone === 'ok' ? 'ok' : '' },
  ]);
  view.body.appendChild(grid);

  const sec = view.section('正文', `${ago(digest.createdAt)}编好`);
  sec.appendChild(view.text(digest.body || '（这一期没有正文）'));
  view.button('去数据屋', { href: '/admin/data', variant: 'ghost' });
}

async function renderNewsdesk(view) {
  const [sourceData, channelData] = await Promise.all([
    getJson('/api/config/sources'),
    getJson('/api/config/channels'),
  ]);
  let sources = Array.isArray(sourceData.sources) ? sourceData.sources : [];
  const channels = Array.isArray(channelData.channels) ? channelData.channels : [];
  const digestChannel = channels.find((c) => c.id === 'daily-digest');

  view.body.innerHTML = '';
  const enabled = sources.filter((s) => s.enabled !== false).length;
  view.body.appendChild(view.stats([
    { label: '启用中的源', value: num(enabled), tone: enabled > 0 ? 'ok' : 'bad' },
    { label: '源总数', value: num(sources.length) },
    { label: '日报送达', value: digestChannel?.send_at || '未设', small: true },
    { label: '抓取时点', value: '每天 04:00', small: true },
  ], 4));

  const timeSec = view.section('日报几点送到', '频道作息');
  timeSec.appendChild(view.row({
    title: '每日定制日报',
    meta: '投递时间由邮差的 cron 决定，界面这行只是展示。改时间要两处一起改。',
    right: h('span', 'fp-chip mono', digestChannel?.send_at || '未设'),
  }));
  timeSec.appendChild(view.note('要改送达时间：控制台 → 配置屋 → 频道，同时把 postcat 的 cron 改成同一时刻，否则界面和实际会对不上。'));

  const listSec = view.section('订哪些源', `点开关即时生效 · ${enabled}/${sources.length} 开着`);
  const listHint = listSec.querySelector('.fp-sec-h i');
  const msg = view.note('');
  const list = h('div');
  listSec.appendChild(list);

  const paint = () => {
    list.innerHTML = '';
    for (const source of sources) {
      const on = source.enabled !== false;
      const right = h('div', 'fp-right');
      const toggle = h('button', 'fp-toggle' + (on ? ' on' : ''));
      toggle.type = 'button';
      toggle.title = on ? '点一下停掉这个源' : '点一下恢复这个源';
      toggle.addEventListener('click', async () => {
        if (toggle.disabled) return;
        toggle.disabled = true;
        const next = sources.map((item) => (item.id === source.id ? { ...item, enabled: !on } : item));
        try {
          await sendJson('/api/config/sources', 'PUT', { sources: next });
          sources = next;
          msg.className = 'fp-note ok';
          msg.textContent = `已${on ? '停掉' : '恢复'} ${source.id}，下一轮抓取就按新设置走。`;
          paint();
          const alive = sources.filter((s) => s.enabled !== false).length;
          if (listHint) listHint.textContent = `点开关即时生效 · ${alive}/${sources.length} 开着`;
        } catch (err) {
          msg.className = 'fp-note err';
          msg.textContent = '没改成：' + (err.message || '再试一次');
          toggle.disabled = false;
        }
      });
      right.appendChild(toggle);
      const meta = [source.type, ...(Array.isArray(source.tags) ? source.tags : [])].join(' · ');
      list.appendChild(view.row({ title: source.id, meta, right, dim: !on, tone: on ? 'ok' : '' }));
    }
  };
  paint();
  listSec.appendChild(msg);
  view.button('去配置屋', { href: '/admin/config', variant: 'ghost' });
}

// ── 插件面板（panel 插件）────────────────────────────────────────────────
//
// 面板是第三方静态页，宿主按 `/plugins/<id>/<version>/...` 托管、用 iframe 沙箱加载。
// 它拿不到 cookie（没有 allow-same-origin），只能发三种 postMessage：
//   { meow:1, type:'ready' }                      → 宿主回 api 白名单
//   { meow:1, type:'resize', height }             → 调 iframe 高度
//   { meow:1, type:'fetch', id, path }            → 宿主带会话代取只读接口
// 消息必须带 meow:1，且只认它自己那个 contentWindow 发来的——别放宽成「谁都能问」。

function mountPanel(container, panel) {
  container.innerHTML = '';
  const frame = h('iframe', 'fp-panel-frame');
  frame.src = panel.url;
  frame.title = panel.name;
  // 不给 allow-same-origin：面板与宿主不同源，读不到 cookie / DOM
  frame.setAttribute('sandbox', 'allow-scripts allow-forms');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  container.appendChild(frame);

  const reply = (payload) => {
    try {
      frame.contentWindow.postMessage({ meow: 1, ...payload }, '*');
    } catch {
      // iframe 已经卸载，消息丢掉即可
    }
  };

  const onMessage = async (event) => {
    if (!frame.contentWindow || event.source !== frame.contentWindow) return;
    const data = event.data;
    if (!data || data.meow !== 1 || typeof data.type !== 'string') return;

    if (data.type === 'ready') {
      reply({ type: 'host', apiVersion: 2, api: PANEL_API_PREFIXES });
      return;
    }

    if (data.type === 'resize') {
      const height = Math.max(240, Math.min(900, Number(data.height) || 0));
      frame.style.height = height + 'px';
      return;
    }

    if (data.type === 'fetch') {
      const id = data.id;
      const target = String(data.path ?? '');
      const method = String(data.method ?? 'GET').toUpperCase();
      const allowed =
        method === 'GET' &&
        PANEL_API_PREFIXES.some(
          (prefix) => target === prefix || target.startsWith(prefix + '?') || target.startsWith(prefix + '/'),
        );
      if (!allowed) {
        reply({ type: 'fetch', id, ok: false, status: 403, body: { error: 'bridge-denied' } });
        return;
      }
      try {
        const res = await fetch(target, { credentials: 'same-origin', headers: { accept: 'application/json' } });
        const text = (await res.text()).slice(0, 512 * 1024);
        let body = text;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          // 非 JSON 原样回文本
        }
        reply({ type: 'fetch', id, ok: res.ok, status: res.status, body });
      } catch (err) {
        reply({ type: 'fetch', id, ok: false, status: 0, body: { error: String((err && err.message) || err) } });
      }
    }
  };

  window.addEventListener('message', onMessage);
  // 换面板或关掉面板时摘掉监听：MutationObserver 比在 close() 里逐个登记可靠，
  // 也不会因为「面板被 view.body.innerHTML='' 清掉」而留下悬挂回调。
  const observer = new MutationObserver(() => {
    if (container.contains(frame)) return;
    window.removeEventListener('message', onMessage);
    observer.disconnect();
  });
  observer.observe(container, { childList: true });
  return frame;
}

async function renderPanelSection(view) {
  let panels;
  try {
    const data = await getJson('/api/panels');
    panels = Array.isArray(data.panels) ? data.panels : [];
  } catch (err) {
    // 401 交给 open() 统一跳登录；其余错误只影响这一节，不拖垮整张书架
    if (err && err.code === 401) throw err;
    const sec = view.section('插件面板', '读不到列表');
    sec.appendChild(view.note(`面板列表暂时取不到：${(err && err.message) || err}`, 'warn'));
    return;
  }

  const sec = view.section('插件面板', panels.length ? `${panels.length} 块 · iframe 沙箱` : undefined);
  if (panels.length === 0) {
    sec.appendChild(
      view.note('还没装带面板的插件。面板只对管理员开放：装一块面板，等于让它以你的会话读白名单里的只读接口。'),
    );
    return;
  }

  const pick = h('div', 'fp-panel-pick');
  const host = h('div', 'fp-panel-host');
  for (const panel of panels) {
    const btn = h('button', 'fp-btn ghost small', panel.name);
    btn.type = 'button';
    btn.title = panel.description || panel.name;
    btn.addEventListener('click', () => {
      for (const el of pick.children) el.classList.remove('is-on');
      btn.classList.add('is-on');
      mountPanel(host, panel);
    });
    pick.appendChild(btn);
  }
  sec.appendChild(pick);
  sec.appendChild(host);
}

async function renderSkills(view) {
  const data = await getJson('/api/home/skills');
  const cats = Array.isArray(data.cats) ? data.cats : [];
  view.body.innerHTML = '';
  const total = cats.reduce((sum, cat) => sum + cat.actions.length, 0);
  view.body.appendChild(view.stats([
    { label: '在册的猫', value: num(cats.length) },
    { label: '挂着的技能', value: num(total) },
    { label: '引用原件', value: num(cats.reduce((n, c) => n + c.actions.filter((a) => a.mode !== 'copy').length, 0)) },
    { label: '本地副本', value: num(cats.reduce((n, c) => n + c.actions.filter((a) => a.mode === 'copy').length, 0)) },
  ], 4));

  if (cats.length === 0) {
    view.body.appendChild(view.empty('书架是空的', '还没有注册任何一只猫。'));
  } else {
    for (const cat of cats) {
      const sec = view.section(`${cat.name} · ${cat.role}`, `${cat.actions.length} 本`);
      if (cat.actions.length === 0) {
        sec.appendChild(view.note('这本架上还没挂技能。'));
        continue;
      }
      for (const action of cat.actions) {
        const copy = action.mode === 'copy';
        sec.appendChild(view.row({
          title: action.name,
          meta: [action.id, action.room ? roomLabel(action.room) : null, action.hasPrompt ? '带提示词' : null].filter(Boolean).join(' · '),
          right: h('span', 'fp-chip ' + (copy ? 'warn' : ''), copy ? '本地副本' : '引用原件'),
        }));
      }
    }
  }
  await renderPanelSection(view);
  view.button('去培训屋', { href: '/admin/training', variant: 'ghost' });
}

async function renderCats(view) {
  const data = await getJson('/api/agents');
  const agents = Array.isArray(data.agents) ? data.agents : [];
  view.body.innerHTML = '';
  const working = agents.filter((a) => ['working', 'thinking', 'transferring'].includes(a.runtime?.state)).length;
  view.body.appendChild(view.stats([
    { label: '在册', value: num(agents.length), unit: '只' },
    { label: '正在干活', value: num(working), tone: working > 0 ? 'ok' : '' },
    { label: '连续失败', value: num(agents.filter((a) => (a.runtime?.consecutiveFailures ?? 0) > 0).length), tone: agents.some((a) => (a.runtime?.consecutiveFailures ?? 0) > 0) ? 'bad' : 'ok' },
    { label: '今日出勤', value: num(agents.filter((a) => a.runtime?.lastRunAt).length) },
  ], 4));

  const sec = view.section('名册', '按最近出勤排');
  if (agents.length === 0) {
    sec.appendChild(view.empty('窝里没有猫', '还没有注册任何一只猫。'));
    return;
  }
  const sorted = [...agents].sort((a, b) => String(b.runtime?.lastRunAt ?? '').localeCompare(String(a.runtime?.lastRunAt ?? '')));
  for (const agent of sorted) {
    const runtime = agent.runtime ?? {};
    const failures = runtime.consecutiveFailures ?? 0;
    const stateLabel = STATE_LABEL[runtime.state] ?? '待着';
    const right = h('span', 'fp-chip ' + (failures > 0 ? 'bad' : runtime.state === 'working' ? 'ok' : ''), stateLabel);
    const last = runtime.lastRunAt ? `上次 ${ago(runtime.lastRunAt)}` : '今天还没出勤';
    sec.appendChild(view.row({
      title: agent.cat?.name ?? agent.id,
      meta: `${agent.cat?.role ?? '住客'} · ${roomLabel(runtime.room)} · ${last}${failures > 0 ? ` · 连续失败 ${failures} 次` : ''}`,
      right,
      tone: failures > 0 ? 'bad' : runtime.state === 'working' ? 'ok' : '',
    }));
  }
}

async function renderOverview(view) {
  const data = await getJson('/api/home/overview');
  const today = data.today ?? {};
  const month = data.month ?? {};
  view.body.innerHTML = '';

  view.body.appendChild(view.stats([
    { label: '今天运行', value: num(today.runs), unit: '次', tone: today.runs > 0 ? 'ok' : '' },
    { label: '失败 / 超时', value: num(today.failed), unit: '次', tone: today.failed > 0 ? 'bad' : 'ok' },
    { label: '今天事件', value: num(today.events), unit: '条' },
    { label: '今天 token', value: compact(today.tokens?.total), unit: '' },
  ], 4));

  const sec = view.section('今天的猫', today.date || '');
  if (!today.agents || today.agents.length === 0) {
    sec.appendChild(view.empty('今天还没跑过', '到 04:00 记者猫先出门，之后才会有运行记录。'));
  } else {
    for (const agent of today.agents) {
      sec.appendChild(view.row({
        title: agent.agent,
        meta: `成功 ${agent.ok} · 失败 ${agent.failed} · 平均 ${agent.runs ? Math.round(agent.durationMs / agent.runs) : 0}ms`,
        right: h('span', 'fp-chip mono', `${num(agent.tokens)} tok`),
        tone: agent.failed > 0 ? 'bad' : 'ok',
      }));
    }
  }

  const warnSec = view.section('需要留意', 'warn / error 级事件');
  if (!today.problems || today.problems.length === 0) {
    warnSec.appendChild(view.note('今天没有异常，连一条 warn 都没有。'));
  } else {
    for (const problem of today.problems) {
      warnSec.appendChild(view.row({
        title: `${problem.type}${problem.agent ? ' · ' + problem.agent : ''}`,
        meta: `${fmtTime(problem.ts)} · ${problem.message || '（没有细节）'}`,
        right: h('span', 'fp-chip bad', '要看'),
      }));
    }
  }

  view.body.appendChild(view.note(
    `本月累计 ${num(month.runs)} 次运行、${num(month.tokens?.total)} token，月租记在老账房。`,
  ));
  view.button('去数据屋', { href: '/admin/data', variant: 'ghost' });
}

async function renderLedger(view) {
  const data = await getJson('/api/home/overview');
  const month = data.month ?? {};
  const ledger = data.ledger ?? {};
  view.body.innerHTML = '';

  const rent = Number(ledger.rentCny ?? 0);
  const statsRow = view.stats([
    { label: '本月 token', value: compact(month.tokens?.total) },
    // 分隔符用「·」：Kenney Future 的斜杠会渲染成一个小钩子，在统计格里很难看
    { label: '输入 / 输出', value: `${compact(month.tokens?.prompt)} · ${compact(month.tokens?.completion)}`, small: true },
    { label: '本月运行', value: num(month.runs), unit: '次' },
    { label: '服务器月租', value: rent > 0 ? '¥' + num(rent) : '未记账', tone: rent > 0 ? '' : 'bad' },
  ], 4);
  view.body.appendChild(statsRow);

  const rentSec = view.section('服务器月租', ledger.rentNote || '记一次就行');
  const moneyWrap = view.field('每月多少钱（人民币）', '留 0 表示不记这笔');
  const money = h('input');
  money.type = 'text';
  money.inputMode = 'decimal';
  money.value = rent > 0 ? String(rent) : '';
  money.placeholder = '例如 68';
  rentSec.appendChild(moneyWrap.wrap);
  moneyWrap.wrap.appendChild(money);

  const noteWrap = view.field('备注', '机房、配置，随便写');
  const noteInput = h('input');
  noteInput.type = 'text';
  noteInput.value = ledger.rentNote ?? '';
  noteInput.placeholder = 'OCI 新加坡 · 2 vCPU / 1GB';
  rentSec.appendChild(noteWrap.wrap);
  noteWrap.wrap.appendChild(noteInput);

  const msg = view.note('');
  rentSec.appendChild(msg);

  const save = view.button('记下这笔', {
    onClick: async () => {
      const value = Number(money.value.trim() || '0');
      if (!Number.isFinite(value) || value < 0) {
        msg.className = 'fp-note err';
        msg.textContent = '月租要填一个不小于 0 的数字。';
        return;
      }
      save.disabled = true;
      save.textContent = '正在记账…';
      try {
        await sendJson('/api/home/ledger', 'PUT', { rentCny: value, rentNote: noteInput.value.trim() });
        msg.className = 'fp-note ok';
        msg.textContent = `记好了：每月 ¥${num(value)}。`;
        const cell = statsRow.querySelectorAll('.fp-stat b')[3];
        if (cell) cell.textContent = value > 0 ? '¥' + num(value) : '未记账';
      } catch (err) {
        msg.className = 'fp-note err';
        msg.textContent = '没记上：' + (err.message || '再试一次');
      } finally {
        save.disabled = false;
        save.textContent = '记下这笔';
      }
    },
  });
  save.classList.add('wine');

  const byCat = view.section('本月谁最费钱', '按 token 排');
  const agents = Array.isArray(month.agents) ? [...month.agents].sort((a, b) => b.tokens - a.tokens) : [];
  if (agents.length === 0) {
    byCat.appendChild(view.note('本月还没有运行记录。'));
  } else {
    for (const agent of agents) {
      byCat.appendChild(view.row({
        title: agent.agent,
        meta: `${agent.runs} 次运行 · 失败 ${agent.failed}`,
        right: h('span', 'fp-chip mono', `${num(agent.tokens)} tok`),
      }));
    }
  }

  view.body.appendChild(view.note(
    `AI 月度预算写在 config/site.md 的 runtime.aiMonthlyBudgetUsd（当前 $${ledger.budgetUsd ?? 0}）。token 只是用量，不折算成钱，免得给出假精度。`,
  ));
  view.button('去配置屋', { href: '/admin/config', variant: 'ghost' });
}

function renderAdmin(view) {
  view.body.innerHTML = '';
  const me = view.me;
  const doors = [
    { href: '/admin/data', title: '数据屋', hint: '日报、素材、投递记录', icon: '▤' },
    { href: '/admin/subscriptions', title: '订阅中心', hint: '订阅者的收件方式与类别', icon: '✉' },
    { href: '/admin/training', title: '培训屋', hint: '猫的技能、提示词、动作库', icon: '❑' },
    { href: '/admin/config', title: '配置屋', hint: 'AI 通道、频道、新闻源、账号', icon: '⚙' },
  ];
  const sec = view.section('屋子入口', me ? `${me.display_name} · 管理员` : '');
  const grid = h('div', 'fp-doors');
  for (const door of doors) {
    const a = h('a', 'fp-door');
    a.href = door.href;
    const left = h('div');
    left.appendChild(h('b', null, door.title));
    left.appendChild(h('small', null, door.hint));
    a.append(left, h('span', 'fp-door-icon', door.icon));
    grid.appendChild(a);
  }
  sec.appendChild(grid);

  const backSec = view.section('回小屋', '');
  backSec.appendChild(view.note('这些页面整页跳出去；看完点左上角的「meow-house」就回 3D 小屋。'));

  const statsSec = view.section('账号', '');
  if (me) {
    statsSec.appendChild(view.row({
      title: me.display_name || me.username,
      meta: `${me.username} · ${me.role === 'admin' ? '管理员' : '成员'}`,
      right: h('span', 'fp-chip ok', '已登录'),
      tone: 'ok',
    }));
  }
}

// ── 对外入口 ────────────────────────────────────────────────────────────
export function attachBoards() {
  const panel = ensurePanel();
  panel.addEventListener('pointerdown', (event) => {
    if (event.target === panel) close();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && panel.classList.contains('show')) close();
  });
  return {
    open,
    close,
    current: () => currentAction,
    /** 无头验证用：读当前面板的文字，不点鼠标也能断言。 */
    snapshot: () => {
      const body = document.getElementById('fp-body');
      return {
        open: panel.classList.contains('show'),
        action: currentAction,
        title: document.getElementById('fp-title')?.textContent ?? '',
        tag: document.getElementById('fp-tag')?.textContent ?? '',
        text: body ? body.innerText.slice(0, 1200) : '',
        buttons: [...document.querySelectorAll('#fp-actions .fp-btn')].map((b) => b.textContent.trim()),
      };
    },
  };
}
