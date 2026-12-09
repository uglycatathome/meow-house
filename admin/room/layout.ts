import type { RoomId } from '../types';

export interface Point {
  x: number;
  y: number;
}

export interface RoomBox {
  id: RoomId;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  door: Point;
}

export const ROOMS: Record<RoomId, RoomBox> = {
  'living-room': { id: 'living-room', label: '客厅', x: 40, y: 300, width: 250, height: 280, door: { x: 290, y: 440 } },
  kitchen: { id: 'kitchen', label: '厨房', x: 40, y: 40, width: 220, height: 200, door: { x: 260, y: 140 } },
  'news-house': { id: 'news-house', label: '新闻屋', x: 380, y: 40, width: 250, height: 220, door: { x: 505, y: 260 } },
  'data-house': { id: 'data-house', label: '数据屋', x: 720, y: 40, width: 240, height: 250, door: { x: 720, y: 290 } },
  'training-house': { id: 'training-house', label: '培训屋', x: 380, y: 330, width: 250, height: 240, door: { x: 505, y: 330 } },
  'config-house': { id: 'config-house', label: '配置屋', x: 720, y: 360, width: 240, height: 220, door: { x: 720, y: 360 } },
};

const NODES: Record<string, Point> = {
  hall1: { x: 330, y: 300 },
  hall2: { x: 330, y: 140 },
  hall3: { x: 330, y: 440 },
  hall4: { x: 660, y: 300 },
  hall5: { x: 660, y: 170 },
};

const EDGES: Array<[string, string]> = [
  ['living-room', 'hall3'],
  ['kitchen', 'hall2'],
  ['news-house', 'hall2'],
  ['data-house', 'hall5'],
  ['training-house', 'hall1'],
  ['config-house', 'hall4'],
  ['hall1', 'hall2'],
  ['hall1', 'hall3'],
  ['hall1', 'hall4'],
  ['hall4', 'hall5'],
  ['hall5', 'hall2'],
];

function pointOf(id: string): Point {
  return ROOMS[id as RoomId]?.door ?? NODES[id]!;
}

export function findPath(from: RoomId, to: RoomId): Point[] {
  if (from === to) return [ROOMS[from].door];
  const start = from;
  const goal = to;
  const queue: string[] = [start];
  const previous = new Map<string, string | null>([[start, null]]);
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === goal) break;
    for (const [a, b] of EDGES) {
      const next = a === current ? b : b === current ? a : null;
      if (!next || previous.has(next)) continue;
      previous.set(next, current);
      queue.push(next);
    }
  }
  if (!previous.has(goal)) return [];
  const chain: string[] = [];
  let cursor: string | null = goal;
  while (cursor) {
    chain.unshift(cursor);
    cursor = previous.get(cursor) ?? null;
  }
  return chain.map(pointOf);
}

export const HOUSE_WIDTH = 1000;
export const HOUSE_HEIGHT = 640;

const OFFSET_SPAN = 15;

const SLOT_PADDING = 55;
const SLOT_COLS = 3;
const SLOT_ROWS = 2;

function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function stableOffset(id: string, index: number): Point {
  const seed = (hashString(id) + Math.imul(index + 1, 0x9e3779b1)) >>> 0;
  const x = ((seed % (OFFSET_SPAN * 2 - 1)) + 1) - OFFSET_SPAN;
  const y = ((((seed >>> 8) ^ seed) % (OFFSET_SPAN * 2 - 1)) + 1) - OFFSET_SPAN;
  return { x, y };
}

function buildSlots(box: RoomBox): Point[] {
  const innerWidth = Math.max(0, box.width - SLOT_PADDING * 2);
  const innerHeight = Math.max(0, box.height - SLOT_PADDING * 2);
  const points: Point[] = [];
  for (let row = 0; row < SLOT_ROWS; row += 1) {
    for (let col = 0; col < SLOT_COLS; col += 1) {
      points.push({
        x: box.x + SLOT_PADDING + (innerWidth * col) / (SLOT_COLS - 1),
        y: box.y + SLOT_PADDING + (innerHeight * row) / (SLOT_ROWS - 1),
      });
    }
  }
  return points;
}

export const ROOM_SLOTS = Object.fromEntries(
  (Object.keys(ROOMS) as RoomId[]).map((room) => [room, buildSlots(ROOMS[room])]),
) as Record<RoomId, Point[]>;

export function slotKey(room: RoomId, index: number): string {
  return `${room}:${index}`;
}

export interface SlotAllocation {
  key: string;
  index: number;
  point: Point;
}

export function allocateSlot(room: RoomId, agentId: string, occupied: Set<string>): SlotAllocation | null {
  const slots = ROOM_SLOTS[room];
  const start = hashString(agentId) % slots.length;
  for (let step = 0; step < slots.length; step += 1) {
    const index = (start + step) % slots.length;
    const key = slotKey(room, index);
    if (!occupied.has(key)) {
      return { key, index, point: slots[index]! };
    }
  }
  return null;
}
