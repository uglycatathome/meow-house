// 后端状态 → 3D 表现的纯映射，不依赖 DOM / Three，方便在 Node 里单测。

/** CatState → 模型内置动画名（模型里只有 static/idle/walk/run/eat/dance/gesture-*）。 */
export const STATE_CLIP = {
  idle: 'idle',
  queued: 'idle',
  walking: 'walk',
  thinking: 'idle',
  working: 'eat',
  transferring: 'walk',
  sick: 'gesture-negative',
  sleeping: 'idle',
};

/** 这些状态下猫待在房间里不动；其余状态交给漫游逻辑。 */
export const STATIONARY_STATES = new Set(['queued', 'thinking', 'working', 'sick', 'sleeping']);

/** 后端 RoomId → 场景房间代号（见 index.html 的 roomCodeAt）。 */
export const ROOM_CODE = {
  'living-room': 'L',
  kitchen: 'K',
  'news-house': 'D',
  'data-house': 'S',
  'training-house': 'G',
  'config-house': 'H',
};

export const ROOM_LABEL = {
  'living-room': '客厅',
  kitchen: '厨房',
  'news-house': '餐厅',
  'data-house': '书房',
  'training-house': '阳光房',
  'config-house': '门厅',
};

export const STATE_LABEL = {
  idle: '在闲逛',
  queued: '排着队等活',
  walking: '在路上',
  thinking: '在琢磨事情',
  working: '在干活',
  transferring: '在搬东西',
  sick: '有点不舒服',
  sleeping: '在睡觉',
};

export function clipFor(state) {
  return STATE_CLIP[state] ?? 'idle';
}

export function isStationary(state) {
  return STATIONARY_STATES.has(state);
}

export function roomCodeFor(room) {
  return ROOM_CODE[room] ?? 'L';
}

function clock(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 把 snapshot 里的 agent + runtime 变成对话卡要用的文案。
 *
 * profile 是可选的静态名册条目（roster.js）：给了就用它的招呼语和自我介绍。
 * 自我介绍必须说清具体职责，这条文案写不进 agent.md（后端只存 name/role/breed），
 * 所以留在 web/cat-copy.js 里，由 `npm run roster` 并进名册、`roster:check` 保证不漂移。
 */
export function describeAgent(agent, runtime, profile) {
  const meta = agent.cat ?? {};
  const name = meta.name ?? profile?.name ?? agent.id;
  const role = meta.role ?? profile?.role ?? '住客';
  const state = runtime?.state ?? 'idle';
  const room = ROOM_LABEL[runtime?.room] ?? '客厅';
  const failures = runtime?.consecutiveFailures ?? 0;
  const last = runtime?.lastRunAt ? clock(runtime.lastRunAt) : null;
  // 没接实时状态（访客的演示猫）：别编出勤记录，说清怎么才能看到真的。
  const live = Boolean(runtime);

  return {
    duty: role,
    greeting: profile?.greeting ?? `我是${name}，${role}。这会儿${STATE_LABEL[state] ?? '在家里待着'}。`,
    intro: profile?.intro ?? `${meta.breed ? meta.breed + '，' : ''}平时在${room}。`,
    output: !live
      ? '还没接实时状态。点底部的「订阅」登录，这里就会显示我上一次出勤的时间。'
      : last
        ? `上次出勤：${last}`
        : '今天还没出勤，正等着叫号。',
    health: !live
      ? { state: 'ok', label: '待命', line: '还没接实时状态；点底部的「订阅」能看到我的健康状况。' }
      : failures > 0
        ? { state: 'warn', label: `连续失败 ${failures} 次`, line: '有点不顺，我还在自己重试。' }
        : { state: 'ok', label: '状态良好', line: '一切都好。' },
  };
}
