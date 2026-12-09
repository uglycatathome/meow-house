// === 复古家庭小屋的纯逻辑模块：户型、碰撞、慢速漫游、寻路与过门会车 ===
// 不依赖 Three.js，便于用 Node 单独做碰撞与死锁回归测试。

export const CAT_RADIUS = 0.22;
export const GRID = 0.5;
export const MIN_CAT_DISTANCE = CAT_RADIUS * 2 + 0.08;
// 两猫交会时的极限间距。刻意不低于正常间距：贴着墙缝硬挤会把猫卡进家具角落，
// 视觉上也不像猫，宁可让一只退到旁边等，也不要穿模。
export const SQUEEZE_DISTANCE = MIN_CAT_DISTANCE;
const cellSetCache = new WeakMap();

function getCellSet(cells) {
  let set = cellSetCache.get(cells);
  if (!set) { set = new Set(cells.map(c => c.x + ',' + c.z)); cellSetCache.set(cells, set); }
  return set;
}

export function createLayout(rows) {
  const cells = [];
  rows.forEach((row, z) => {
    [...row].forEach((room, x) => {
      if (room !== ' ') cells.push({ x, z, room });
    });
  });
  return cells;
}

export function roomAt(cells, x, z) {
  const found = cells.find(c => x >= c.x && x < c.x + 1 && z >= c.z && z < c.z + 1);
  return found ? found.room : null;
}

// 猫咪中心必须完整落在房屋格子里；相邻两格共享的边不设内缩，猫才能穿过房门。
export function isInsideHouse(cells, x, z, margin = CAT_RADIUS + 0.04) {
  const set = getCellSet(cells);
  for (const c of cells) {
    if (x < c.x || x >= c.x + 1 || z < c.z || z >= c.z + 1) continue;
    const left = x >= c.x + margin || set.has((c.x - 1) + ',' + c.z);
    const right = x <= c.x + 1 - margin || set.has((c.x + 1) + ',' + c.z);
    const top = z >= c.z + margin || set.has(c.x + ',' + (c.z - 1));
    const bottom = z <= c.z + 1 - margin || set.has(c.x + ',' + (c.z + 1));
    if (left && right && top && bottom) return true;
  }
  return false;
}

// 圆 vs AABB：用来让猫咪不要穿进家具或墙体。
export function circleRectHit(cx, cz, r, rect) {
  const nx = Math.max(rect.minX, Math.min(cx, rect.maxX));
  const nz = Math.max(rect.minZ, Math.min(cz, rect.maxZ));
  const dx = cx - nx, dz = cz - nz;
  return dx * dx + dz * dz < r * r;
}

export function canOccupyStatic(x, z, ctx) {
  const cells = ctx.cells, obstacles = ctx.obstacles;
  if (!isInsideHouse(cells, x, z, ctx.margin ?? CAT_RADIUS + 0.04)) return false;
  for (const rect of obstacles) {
    if (circleRectHit(x, z, CAT_RADIUS + 0.04, rect)) return false;
  }
  return true;
}

export function canOccupy(catId, x, z, cats, ctx, minDist = MIN_CAT_DISTANCE) {
  if (!canOccupyStatic(x, z, ctx)) return false;
  for (const other of cats) {
    if (other.id === catId) continue;
    const dx = x - other.x, dz = z - other.z;
    if (dx * dx + dz * dz < minDist * minDist) return false;
  }
  return true;
}

export function randomFreePoint(ctx, rng = Math.random) {
  for (let i = 0; i < 160; i++) {
    const c = ctx.cells[Math.floor(rng() * ctx.cells.length)];
    const x = c.x + 0.3 + rng() * 0.4;
    const z = c.z + 0.3 + rng() * 0.4;
    if (canOccupyStatic(x, z, ctx)) return { x, z };
  }
  const c = ctx.cells[0];
  return { x: c.x + 0.5, z: c.z + 0.5 };
}

function toGrid(v) { return Math.round(v / GRID); }
function toWorld(v) { return v * GRID; }
function key(x, z) { return x + ',' + z; }
function heuristic(a, b) { return Math.hypot(a.x - b.x, a.z - b.z); }

function passableCell(gx, gz, ctx) {
  const x = toWorld(gx), z = toWorld(gz);
  return canOccupyStatic(x, z, ctx);
}

function nearestPassable(gx, gz, ctx, radius = 10) {
  if (passableCell(gx, gz, ctx)) return { x: gx, z: gz };
  for (let r = 1; r <= radius; r++) {
    let best = null, bestD = Infinity;
    for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
      const nx = gx + dx, nz = gz + dz;
      if (!passableCell(nx, nz, ctx)) continue;
      const d = dx * dx + dz * dz;
      if (d < bestD) { bestD = d; best = { x: nx, z: nz }; }
    }
    if (best) return best;
  }
  return null;
}

// 其它猫的位置作为“软障碍”加到代价里，猫会自然从旁边绕过，而不是顶着对方走。
function crowdCost(x, z, avoid) {
  if (!avoid) return 0;
  let c = 0;
  for (const o of avoid) {
    const d = Math.hypot(x - o.x, z - o.z);
    if (d < 1.15) c += (1.15 - d) * 3.4;
  }
  return c;
}

// 八方向 A*，禁止斜穿墙角；返回世界坐标路径点。
export function findPath(start, goal, ctx, avoid = null) {
  const s = nearestPassable(toGrid(start.x), toGrid(start.z), ctx);
  const g = nearestPassable(toGrid(goal.x), toGrid(goal.z), ctx);
  if (!s || !g) return null;
  const startKey = key(s.x, s.z), goalKey = key(g.x, g.z);
  if (startKey === goalKey) return [{ x: goal.x, z: goal.z }];
  const open = [{ x: s.x, z: s.z, g: 0, f: heuristic(s, g) }];
  const came = new Map(), gs = new Map([[startKey, 0]]);
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  let iterations = 0;
  while (open.length && iterations++ < 5000) {
    open.sort((a, b) => a.f - b.f);
    const cur = open.shift();
    const curKey = key(cur.x, cur.z);
    if (curKey === goalKey) {
      const path = [];
      let k = curKey;
      while (k !== startKey) {
        const [px, pz] = k.split(',').map(Number);
        path.push({ x: toWorld(px), z: toWorld(pz) });
        k = came.get(k);
        if (!k) break;
      }
      path.reverse();
      if (path.length) path[path.length - 1] = { x: goal.x, z: goal.z };
      return path;
    }
    for (const [dx, dz] of dirs) {
      const nx = cur.x + dx, nz = cur.z + dz;
      if (!passableCell(nx, nz, ctx)) continue;
      if (dx && dz && (!passableCell(cur.x + dx, cur.z, ctx) || !passableCell(cur.x, cur.z + dz, ctx))) continue;
      const wx = toWorld(nx), wz = toWorld(nz);
      const cost = Math.hypot(dx, dz) + crowdCost(wx, wz, avoid);
      const ng = (gs.get(curKey) ?? Infinity) + cost;
      const nk = key(nx, nz);
      if (ng >= (gs.get(nk) ?? Infinity)) continue;
      came.set(nk, curKey);
      gs.set(nk, ng);
      open.push({ x: nx, z: nz, g: ng, f: ng + heuristic({ x: nx, z: nz }, g) });
    }
  }
  return null;
}

export function setCatPath(cat, goal, ctx, avoid = null) {
  const path = findPath({ x: cat.x, z: cat.z }, goal, ctx, avoid);
  if (!path || !path.length) return false;
  cat.path = path;
  cat.pathIndex = 0;
  cat.goal = { x: goal.x, z: goal.z };
  cat.blockedTime = 0;
  cat.stallTime = 0;
  return true;
}

// === 过门会车：谁在赶路、谁该让开 ===
export const YIELD_RANGE = 1.2;
const STALL_LIMIT = 0.7;

// 朝向：优先看明显超过一步的路点，再看最终目的地；
// 只看眼前 0.5 格的路点会把“绕行”误当成“想往那边走”，判断不出迎面顶牛。
function headingsOf(cat) {
  const out = [];
  const add = (p) => {
    const dx = p.x - cat.x, dz = p.z - cat.z, d = Math.hypot(dx, dz);
    if (d > 1e-5) out.push({ x: dx / d, z: dz / d });
  };
  if (cat.goal) add(cat.goal);
  if (cat.path) {
    for (let i = cat.pathIndex ?? 0; i < cat.path.length; i++) {
      const p = cat.path[i];
      if (Math.hypot(p.x - cat.x, p.z - cat.z) >= 0.45) { add(p); break; }
    }
  }
  return out;
}

function headingOf(cat) {
  return headingsOf(cat)[0] || null;
}

function rankOf(cat, cats) {
  return typeof cat.rank === 'number' ? cat.rank : cats.indexOf(cat);
}

// 正前方挡住去路的猫：用于判断是“迎面会车”还是被人挡着。
export function findBlocker(cat, cats) {
  const dirs = headingsOf(cat);
  if (!dirs.length) return null;
  let best = null, bestD = Infinity;
  for (const o of cats) {
    if (o === cat || o.id === cat.id) continue;
    const dx = o.x - cat.x, dz = o.z - cat.z, d = Math.hypot(dx, dz);
    if (d > YIELD_RANGE || d < 1e-4) continue;
    const ahead = dirs.some(h => (dx * h.x + dz * h.z) / d > 0.15);
    if (!ahead) continue;
    if (d < bestD) { bestD = d; best = o; }
  }
  return best;
}

// 沿走廊侧壁的“贴边点”：让行时把通道腾得最干净的位置。
// 只按自己的朝向侧移是不够的——猫面向房间时侧移方向正好顺着走廊，
// 看着让了半米，其实还压在中线上，对面照样过不去。
function nudgeSpots(cat, ctx) {
  const out = [];
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    let last = null;
    for (let d = 0.12; d <= 2.2; d += 0.12) {
      const x = cat.x + dx * d, z = cat.z + dz * d;
      if (!canOccupyStatic(x, z, ctx)) break;
      last = { x, z };
    }
    if (last) out.push(last);
  }
  return out;
}

// 让行：找一个能真正腾出通道的侧后方落点，先让对面过去，之后再回到原目的地。
export function yieldAside(cat, blocker, cats, ctx) {
  const goal = cat.goal || cat.pendingGoal;
  if (!goal) return false;
  const h = headingOf(cat) || { x: 0, z: 0 };
  const px = -h.z, pz = h.x;
  const candidates = [];
  // 侧向让开优先，其次沿原路退回；门口太窄时退回走廊也能解除顶牛。
  for (const dist of [0.7, 1.0, 1.35]) {
    for (const s of [1, -1]) candidates.push({ x: cat.x + px * dist * s, z: cat.z + pz * dist * s });
  }
  for (const dist of [0.7, 1.0, 1.35]) candidates.push({ x: cat.x - h.x * dist, z: cat.z - h.z * dist });
  // 再补上贴边点：真正把身体让到墙根，对面才有整条通道可走。
  for (const p of nudgeSpots(cat, ctx)) candidates.push(p);

  let best = null, bestScore = Infinity;
  for (const p of candidates) {
    if (!canOccupyStatic(p.x, p.z, ctx)) continue;
    const dm = Math.hypot(p.x - blocker.x, p.z - blocker.z);
    if (dm < 0.86) continue;
    if (Math.hypot(p.x - cat.x, p.z - cat.z) < 0.28) continue;
    const path = findPath({ x: cat.x, z: cat.z }, p, ctx);
    if (!path || !path.length) continue;
    let len = 0, prev = { x: cat.x, z: cat.z };
    for (const q of path) { len += Math.hypot(q.x - prev.x, q.z - prev.z); prev = q; }
    if (len > 2.6) continue;
    // 够用就好：离对面 0.86~1.2 已能让路，此时优先选走路最少的位置，
    // 免得猫为了“让得漂亮”一路小跑到走廊尽头。
    const score = len - Math.min(dm, 1.2) * 0.6;
    if (score < bestScore) { bestScore = score; best = path; }
  }
  if (!best) return false;
  cat.pendingGoal = { x: goal.x, z: goal.z };
  cat.path = best; cat.pathIndex = 0;
  cat.yielding = true; cat.yieldTimer = 2.6;
  cat.blockedTime = 0; cat.stallTime = 0;
  return true;
}

function tryYield(cat, cats, ctx) {
  if (cat.yieldCooldown > 0) return false;
  const blocker = findBlocker(cat, cats);
  if (!blocker) return false;
  // 只让优先级低的那只退，避免两只猫互相谦让一起卡住。
  if (rankOf(cat, cats) <= rankOf(blocker, cats)) return false;
  return yieldAside(cat, blocker, cats, ctx);
}

// 慢速移动：会碰到家具/墙/其他猫时先侧滑；侧滑也走不动就判定堵住，触发让行。
export function stepCat(cat, dt, cats, ctx) {
  if (cat.hoverPaused) return { status: 'paused' };
  if (cat.yieldCooldown > 0) cat.yieldCooldown -= dt;
  if (cat.yielding) {
    cat.yieldTimer = (cat.yieldTimer ?? 0) - dt;
    const pathDone = !cat.path || cat.pathIndex >= cat.path.length;
    if (pathDone || cat.yieldTimer <= 0) {
      // 让开之后先原地等：对面还没过去就别急着回到原路线，
      // 否则两只猫会来回“谦让”，各自绕一大圈却谁也过不去。
      // 只看“是不是真的贴脸挡路”，不看对方在不在前 1.2 米：
      // 对方到了终点点就在旁边站着，用朝向判断会让自己永远等下去。
      const crowded = cats.some(o => o !== cat && Math.hypot(o.x - cat.x, o.z - cat.z) < 0.62);
      const resume = () => cat.pendingGoal &&
        setCatPath(cat, cat.pendingGoal, ctx, cats.filter(o => o !== cat));
      if (!crowded && resume()) {
        cat.yielding = false; cat.pendingGoal = null; cat.yieldTimer = 0; cat.yieldCooldown = 2.2;
        return { status: 'resume' };
      }
      if (cat.yieldTimer < -6) {
        // 等太久就强行上路：对方可能只是停在旁边休息，一直等下去会僵成雕塑。
        if (resume()) {
          cat.yielding = false; cat.pendingGoal = null; cat.yieldTimer = 0; cat.yieldCooldown = 1.5;
          return { status: 'resume' };
        }
        cat.yielding = false; cat.pendingGoal = null; cat.yieldTimer = 0; cat.yieldCooldown = 1.5;
        cat.stallTime = 0; cat.blockedTime = 0;
        return { status: 'yield-timeout' };
      }
      if (pathDone) return { status: 'yield-wait' };
    }
  }
  if (!cat.path || cat.pathIndex >= cat.path.length) return { status: 'idle' };
  const target = cat.path[cat.pathIndex];
  const dx = target.x - cat.x, dz = target.z - cat.z;
  const dist = Math.hypot(dx, dz);
  // 路点判定给 0.12 的宽容度：猫被同伴挤着会从路点旁边滑过去，
  // 只认 0.06 就会为了够那个已经错过的点而掉头，和让行的同伴顶在一起抖。
  if (dist < 0.12) { cat.pathIndex++; return { status: 'waypoint' }; }
  const speed = ctx.speed ?? 0.28;
  const step = Math.min(speed * dt, dist);
  const ux = dx / dist, uz = dz / dist;
  // 尝试顺序很关键：按偏离目标方向的夹角从小到大搜索，
  // 第一档就能走时几乎零成本；被同伴挡住时又能细到 15°，沿走廊侧壁擦过去，
  // 而不是在 45°/90° 之间二选一、被逼着往回走。
  const angles = [];
  for (let deg = 0; deg <= 180; deg += 15) { angles.push(deg); if (deg > 0 && deg < 180) angles.push(-deg); }
  let move = null;
  // 第二轮只放宽 1.2 厘米用于脱困：两只猫正好卡在最小间距的边界上时，
  // 严格判定会把“保持距离的切向滑动”也判成撞人，猫就彻底动不了了。
  // 这点误差肉眼看不出来，而且下一帧的分离逻辑会把它推回去。
  for (const minDist of [MIN_CAT_DISTANCE, MIN_CAT_DISTANCE - 0.012]) {
    for (const deg of angles) {
      const a = deg * Math.PI / 180;
      const vx = ux * Math.cos(a) - uz * Math.sin(a);
      const vz = ux * Math.sin(a) + uz * Math.cos(a);
      const nx = cat.x + vx * step, nz = cat.z + vz * step;
      if (canOccupy(cat.id, nx, nz, cats, ctx, minDist)) { move = { vx, vz, nx, nz }; break; }
    }
    if (move) break;
  }
  if (move) {
    const before = dist;
    cat._mvx = move.nx - cat.x; cat._mvz = move.nz - cat.z;
    cat.x = move.nx; cat.z = move.nz;
    cat.angle = Math.atan2(move.vx, move.vz);
    cat.blockedTime = 0;
    const after = Math.hypot(target.x - cat.x, target.z - cat.z);
    // 用“离路点有没有真的靠近”判断卡住，而不是只看这一步能不能走：
    // 否则两只猫会在门口左右蹭，每帧都算“移动成功”，永远触发不了让行。
    if (after > before - step * 0.3) cat.stallTime = (cat.stallTime || 0) + dt;
    else cat.stallTime = Math.max(0, (cat.stallTime || 0) - dt * 1.8);
    if (!cat.yielding && cat.stallTime > STALL_LIMIT && tryYield(cat, cats, ctx)) return { status: 'yielding' };
    return { status: 'moved', vx: move.vx, vz: move.vz };
  }
  cat.blockedTime = (cat.blockedTime || 0) + dt;
  cat.stallTime = (cat.stallTime || 0) + dt;
  if (!cat.yielding && cat.stallTime > STALL_LIMIT * 0.6 && tryYield(cat, cats, ctx)) return { status: 'yielding' };
  return { status: 'blocked' };
}

// 兜底分离：处理生成时或极端帧序下的猫咪互相重叠；悬浮中的猫固定不动。
export function resolveCatOverlap(cats, ctx) {
  for (let pass = 0; pass < 4; pass++) {
    let moved = false;
    for (let i = 0; i < cats.length; i++) for (let j = i + 1; j < cats.length; j++) {
      const a = cats[i], b = cats[j];
      let dx = b.x - a.x, dz = b.z - a.z;
      let d = Math.hypot(dx, dz);
      if (d >= MIN_CAT_DISTANCE) continue;
      if (d < 1e-4) { dx = 1; dz = 0; d = 1; }
      const nx = dx / d, nz = dz / d;
      const need = MIN_CAT_DISTANCE - d + 0.004;
      // 关键修复：分离时只检查静态障碍。若继续用 canOccupy 判定，
      // 推开后的位置仍然“离对方太近”而被自己否决，两只猫一旦贴近就永久粘死。
      if (!a.hoverPaused) {
        const x = a.x - nx * need * .58, z = a.z - nz * need * .58;
        if (canOccupyStatic(x, z, ctx)) { a.x = x; a.z = z; moved = true; }
      }
      if (!b.hoverPaused) {
        const x = b.x + nx * need * .58, z = b.z + nz * need * .58;
        if (canOccupyStatic(x, z, ctx)) { b.x = x; b.z = z; moved = true; }
      }
    }
    if (!moved) break;
  }
}
