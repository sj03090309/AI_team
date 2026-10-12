import { memo, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { markdownToLines } from '@aiteam/shared';
import { ROSTER, withParticle, type Persona } from '../agents';

/** A hand-off older than this is history, not something to act out on load. */
const HANDOFF_FRESH_MS = 2 * 60_000;
import { usePageVisible } from '../usePageVisible';
import { selectTeamState, useRunStore, type StageUiStatus, type TeamActivity } from '../store/runStore';
import { TEAM_CHIP } from './StatusBar';
import { AgentSprite, isPassingFrame, type Accessory, type Facing, type Pose } from './PixelAgent';

/** Scene pixel grid — same units as the 16x16 characters. */
const W = 384;
const H = 180;
const FLOOR_Y = 76;
/** Base stroll speed in scene px per tick; per-intent multipliers vary it. */
const BASE_STEP = 2.0;
const TICK = 130;

type AgentUiState = 'idle' | 'working' | 'done' | 'failed' | 'sleeping';
type Pt = { x: number; y: number };
type IntentKind =
  | 'work' | 'rest' | 'handoff' | 'coffee' | 'window' | 'plant' | 'board' | 'chat' | 'return' | 'idle'
  // at-desk micro-behaviors — what people actually do between errands
  | 'sip' | 'stretch' | 'phone' | 'read';
interface Intent {
  kind: IntentKind;
  label: string;
}
interface Mover extends Pt {
  /** Current leg target. */
  tx: number;
  ty: number;
  /** Remaining legs after (tx,ty) — routed through aisles so nobody walks through a desk. */
  path: Pt[];
  dir: 1 | -1;
  frame: number;
  step: number;
  /** Ramps 0→1 so departures accelerate instead of snapping to full speed. */
  accel: number;
  /** Ticks spent parked — drives the little at-destination animations. */
  actFrame: number;
  /** Per-person phase so gaits and speed wobble never line up. */
  phase: number;
  /** Ticks left of a mid-walk pause (a glance around, a turn). */
  pauseTicks: number;
  intent: Intent;
  waitUntil: number;
}

/** Small random offset, so no two trips trace the exact same line. */
const jitter = (n: number) => (Math.random() - 0.5) * n;

/* ---------------------------- solid furniture ---------------------------- */

interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * A desk's solid footprint, in the same units DeskFront draws it: the slab
 * spans x±27 and the drawer unit hangs below, down to y+16.
 *
 * Routing used to be three hardcoded lanes with no collision test at all, and
 * two of them ran straight through furniture — y=176 crossed all four front
 * desks and y=138 crossed the CEO's — so people visibly walked through solid
 * wood. Nothing checked, so nothing stopped them.
 */
const DESK_RECT = { halfW: 28, top: -1, bottom: 17 };

/** The cleaner's spot is a corner with a mop bucket, not a desk — nothing to hit. */
const OBSTACLES: Rect[] = ROSTER.filter((p) => p.name !== 'cleaner').map((p) => ({
  x0: p.desk.x - DESK_RECT.halfW,
  y0: p.desk.y + DESK_RECT.top,
  x1: p.desk.x + DESK_RECT.halfW,
  y1: p.desk.y + DESK_RECT.bottom,
}));

/** Walkable floor. Above FLOOR_Y is wall, and the very bottom edge is off-scene. */
const WALK_TOP = FLOOR_Y + 8;
const WALK_BOTTOM = H - 1;

/** Grid resolution for the path search. 2px keeps gaps between desks honest. */
const CELL = 2;
const GRID_W = Math.ceil(W / CELL);
const GRID_H = Math.ceil(H / CELL);
/** Half a body width, so nobody clips a desk corner while cutting past it. */
const BODY_PAD = 3;

/**
 * Blocked cells, built once. A cell is blocked if its centre falls inside any
 * desk (padded by half a body) or outside the walkable floor.
 */
const BLOCKED: Uint8Array = (() => {
  const grid = new Uint8Array(GRID_W * GRID_H);
  for (let gy = 0; gy < GRID_H; gy++) {
    for (let gx = 0; gx < GRID_W; gx++) {
      const x = gx * CELL + CELL / 2;
      const y = gy * CELL + CELL / 2;
      const outside = y < WALK_TOP || y > WALK_BOTTOM || x < 2 || x > W - 2;
      const inDesk = OBSTACLES.some(
        (r) =>
          x >= r.x0 - BODY_PAD &&
          x <= r.x1 + BODY_PAD &&
          y >= r.y0 - BODY_PAD &&
          y <= r.y1 + BODY_PAD,
      );
      if (outside || inDesk) grid[gy * GRID_W + gx] = 1;
    }
  }
  return grid;
})();

const cellIndex = (gx: number, gy: number) => gy * GRID_W + gx;
const toCell = (v: number) => Math.min(GRID_W - 1, Math.max(0, Math.floor(v / CELL)));
const toCellY = (v: number) => Math.min(GRID_H - 1, Math.max(0, Math.floor(v / CELL)));

function blockedAt(x: number, y: number): boolean {
  return BLOCKED[cellIndex(toCell(x), toCellY(y))] === 1;
}

/** Every seat is inside its own desk rect, so sitting down must stay legal. */
function isSeat(p: Pt): boolean {
  return ROSTER.some((r) => Math.abs(r.desk.x - p.x) < 3 && Math.abs(r.desk.y - p.y) < 3);
}

/** Nearest walkable point, spiralling outwards. Used when a wander target lands in a desk. */
function nearestFree(p: Pt): Pt {
  if (!blockedAt(p.x, p.y)) return p;
  for (let r = CELL; r <= 48; r += CELL) {
    for (let a = 0; a < 16; a++) {
      const t = (a / 16) * Math.PI * 2;
      const x = p.x + Math.cos(t) * r;
      const y = p.y + Math.sin(t) * r;
      if (x > 2 && x < W - 2 && y > WALK_TOP && y < WALK_BOTTOM && !blockedAt(x, y)) {
        return { x, y };
      }
    }
  }
  return p;
}

/** True when a straight walk from `a` to `b` touches nothing solid. */
function segmentClear(a: Pt, b: Pt): boolean {
  const steps = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / (CELL / 2));
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    if (blockedAt(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t)) return false;
  }
  return true;
}

const NEIGHBOURS: Array<[number, number, number]> = [
  [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
  [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2],
];

/**
 * A* across the blocked grid.
 *
 * The start and goal cells are always enterable even when blocked: a seated
 * person begins inside their own desk, and their destination is often another
 * seat. Everything in between must be clear.
 */
function gridPath(from: Pt, to: Pt): Pt[] | null {
  const sx = toCell(from.x);
  const sy = toCellY(from.y);
  const tx = toCell(to.x);
  const ty = toCellY(to.y);
  const startIdx = cellIndex(sx, sy);
  const goalIdx = cellIndex(tx, ty);
  if (startIdx === goalIdx) return [];

  const came = new Int32Array(GRID_W * GRID_H).fill(-1);
  const gScore = new Float32Array(GRID_W * GRID_H).fill(Infinity);
  const open: Array<{ idx: number; f: number }> = [];
  gScore[startIdx] = 0;
  open.push({ idx: startIdx, f: 0 });
  const seen = new Uint8Array(GRID_W * GRID_H);

  while (open.length > 0) {
    // Small grid (192x90) and short paths — a linear scan beats a heap here.
    let best = 0;
    for (let i = 1; i < open.length; i++) if (open[i].f < open[best].f) best = i;
    const { idx } = open.splice(best, 1)[0];
    if (idx === goalIdx) break;
    if (seen[idx]) continue;
    seen[idx] = 1;

    const cx = idx % GRID_W;
    const cy = (idx - cx) / GRID_W;
    for (const [dx, dy, cost] of NEIGHBOURS) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= GRID_W || ny >= GRID_H) continue;
      const nIdx = cellIndex(nx, ny);
      if (BLOCKED[nIdx] === 1 && nIdx !== goalIdx) continue;
      // No cutting a diagonal through the corner between two solid cells.
      if (dx !== 0 && dy !== 0) {
        if (BLOCKED[cellIndex(cx + dx, cy)] === 1 && BLOCKED[cellIndex(cx, cy + dy)] === 1) continue;
      }
      const tentative = gScore[idx] + cost;
      if (tentative >= gScore[nIdx]) continue;
      gScore[nIdx] = tentative;
      came[nIdx] = idx;
      open.push({ idx: nIdx, f: tentative + Math.hypot(nx - tx, ny - ty) });
    }
  }

  if (came[goalIdx] === -1 && goalIdx !== startIdx) return null;

  const cells: Pt[] = [];
  for (let cur = goalIdx; cur !== -1 && cur !== startIdx; cur = came[cur]) {
    const cx = cur % GRID_W;
    const cy = (cur - cx) / GRID_W;
    cells.push({ x: cx * CELL + CELL / 2, y: cy * CELL + CELL / 2 });
  }
  cells.reverse();
  return cells;
}

/**
 * Routes around the furniture instead of through it.
 *
 * The raw grid path is a staircase of 2px steps, which walks like a machine.
 * String-pulling drops every waypoint that can be skipped with a clear
 * straight line, leaving long natural diagonals with a corner only where a
 * desk actually forces one — the same "not on rails" feel the old jittered
 * L-shapes were reaching for, now with the desks genuinely respected.
 */
function routeTo(from: Pt, to: Pt): Pt[] {
  const goal = isSeat(to) ? to : nearestFree(to);

  if (segmentClear(from, goal)) {
    return [{ x: goal.x, y: goal.y + (isSeat(goal) ? 0 : jitter(3)) }];
  }

  // A seated person starts inside their own desk, and a seat destination ends
  // inside one. Both are legal — you get out of your chair and into it over
  // your own desk, and the desk renders in front of you while you do. So the
  // search runs between the free floor either side, and the seat itself is
  // stitched on as the first/last step. Without this the padded desk sealed
  // people into their chairs and 60% of trips returned no route at all.
  const launch = blockedAt(from.x, from.y) ? nearestFree(from) : from;
  const arrive = blockedAt(goal.x, goal.y) ? nearestFree(goal) : goal;

  const cells = segmentClear(launch, arrive) ? [] : gridPath(launch, arrive);
  if (cells === null) return [];

  const pts = [...(cells.length > 0 ? cells.slice(0, -1) : []), arrive];
  if (arrive !== goal) pts.push(goal);
  const smoothed: Pt[] = [];
  let anchor = from;
  let i = 0;
  while (i < pts.length) {
    let furthest = i;
    for (let j = pts.length - 1; j > i; j--) {
      if (segmentClear(anchor, pts[j])) {
        furthest = j;
        break;
      }
    }
    smoothed.push(pts[furthest]);
    anchor = pts[furthest];
    i = furthest + 1;
  }
  return smoothed;
}

const STORAGE_KEY = 'aiteam.office.v1';
/** Older snapshots start the office fresh instead of resuming a stale scene. */
const RESUME_MAX_AGE_MS = 6 * 60 * 60_000;

/** Everyone at their desk — the cold-start office. */
function freshMovers(): Record<string, Mover> {
  return Object.fromEntries(
    ROSTER.map((p, idx) => [
      p.name,
      {
        x: p.desk.x,
        y: p.desk.y,
        tx: p.desk.x,
        ty: p.desk.y,
        path: [] as Pt[],
        dir: 1 as 1 | -1,
        frame: 0,
        step: Math.floor(Math.random() * 8),
        accel: 0,
        actFrame: Math.floor(Math.random() * 20),
        // random, not idx-derived: identical phases made everyone's gait and
        // speed wobble line up, which is a big part of the "machine" feel
        phase: Math.random() * Math.PI * 2,
        pauseTicks: 0,
        intent: { kind: 'work' as IntentKind, label: '자리에 있음' },
        waitUntil: Date.now() + 8_000 + idx * 3_000 + Math.random() * 18_000,
      },
    ]),
  );
}

/**
 * Restores the office exactly where it was left. Without this every page load
 * reset all seven people to their desks and replayed the same opening — the
 * office looked like it only existed while the tab was focused, instead of
 * being a place that carries on.
 */
function loadMovers(): Record<string, Mover> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return freshMovers();
    const saved = JSON.parse(raw) as { savedAt: number; movers: Record<string, Mover> };
    if (!saved?.movers || Date.now() - saved.savedAt > RESUME_MAX_AGE_MS) return freshMovers();
    // The roster can change between versions — anyone missing starts at their desk.
    const base = freshMovers();
    const now = Date.now();
    const restored: Record<string, Mover> = {};
    for (const p of ROSTER) {
      const m = saved.movers[p.name];
      if (!m || typeof m.x !== 'number' || typeof m.y !== 'number') {
        restored[p.name] = base[p.name];
        continue;
      }
      // A scene saved before desks were solid can have someone standing in the
      // middle of one. Put them back on the floor instead of resuming a pose
      // that is now illegal. Their own seat stays legal.
      const inside = !isSeat({ x: m.x, y: m.y }) && blockedAt(m.x, m.y);
      const spot = inside ? nearestFree({ x: m.x, y: m.y }) : { x: m.x, y: m.y };

      restored[p.name] = {
        ...base[p.name],
        ...m,
        x: spot.x,
        y: spot.y,
        // Any queued route was computed by the old router — drop it and let
        // them pick a fresh, collision-checked destination.
        tx: inside ? spot.x : m.tx,
        ty: inside ? spot.y : m.ty,
        path: inside || !Array.isArray(m.path) ? [] : m.path,
        // Every saved waitUntil is in the past after any real absence, which
        // would send all seven off at the identical tick. Re-stagger.
        waitUntil: Math.max(m.waitUntil, now + 1_200 + Math.random() * 12_000),
      };
    }
    return restored;
  } catch {
    return freshMovers();
  }
}

/** Different errands move at different paces — a hand-off is brisk, a coffee run is not. */
const SPEED: Record<IntentKind, number> = {
  handoff: 1.55,
  return: 1.1,
  chat: 1.0,
  board: 0.9,
  work: 1.0,
  rest: 1.0,
  idle: 0.8,
  plant: 0.75,
  coffee: 0.72,
  window: 0.68,
  // at-desk micro-behaviors never walk, but the map must be total
  sip: 0.8,
  stretch: 0.8,
  phone: 0.8,
  read: 0.8,
};

/**
 * Per-agent movement personality, so two people doing the same errand still
 * look different: how fast they walk, how long their stride is, how soon they
 * get up again, and where they like to go.
 */
interface Trait {
  /** Walking speed multiplier. */
  pace: number;
  /** Stride cadence multiplier — higher = fewer, longer steps. */
  stride: number;
  /** Linger multiplier — below 1 means restless, above 1 means settled. */
  restless: number;
  /** Destinations this person gravitates to (weighted twice as likely). */
  favorites: IntentKind[];
  /** Fixed offset around a shared destination so nobody stands on top of anyone. */
  spot: Pt;
}

const TRAITS: Record<string, Trait> = {
  ceo: { pace: 0.8, stride: 1.24, restless: 1.6, favorites: ['window', 'board'], spot: { x: 5, y: -5 } },
  pm: { pace: 0.92, stride: 1.12, restless: 1.3, favorites: ['board', 'chat'], spot: { x: -9, y: -3 } },
  backend: { pace: 1.08, stride: 0.94, restless: 1.15, favorites: ['coffee'], spot: { x: 7, y: 2 } },
  frontend: { pace: 1.13, stride: 0.9, restless: 0.85, favorites: ['board', 'window'], spot: { x: -3, y: 4 } },
  techlead: { pace: 0.87, stride: 1.16, restless: 1.2, favorites: ['chat'], spot: { x: 11, y: -2 } },
  designer: { pace: 1.04, stride: 0.97, restless: 0.9, favorites: ['window', 'plant'], spot: { x: -13, y: 3 } },
  qa: { pace: 1.0, stride: 1.0, restless: 0.65, favorites: ['coffee', 'chat'], spot: { x: 3, y: -4 } },
  devops: { pace: 0.84, stride: 1.2, restless: 1.35, favorites: ['coffee', 'board'], spot: { x: -7, y: 5 } },
  // 청소부: 브리스크하게 사무실 곳곳을 계속 도는 배경 캐릭터. restless를
  // 아주 낮게(=자리에 오래 안 머묾) 두고 목적지를 넓게 퍼뜨려 늘 이동한다.
  cleaner: { pace: 1.1, stride: 1.05, restless: 0.35, favorites: ['plant', 'coffee', 'window', 'board'], spot: { x: 0, y: 6 } },
};
const DEFAULT_TRAIT: Trait = { pace: 1, stride: 1, restless: 1, favorites: [], spot: { x: 0, y: 0 } };
const traitOf = (name: string): Trait => TRAITS[name] ?? DEFAULT_TRAIT;

/** Parked intents that keep animating (sip, write, water, chat). */
const ANIMATED_PARKED = new Set<IntentKind>([
  'coffee', 'board', 'plant', 'chat', 'sip', 'stretch', 'phone', 'read',
]);

/** Intents that happen in the chair at one's own desk. */
const DESK_KINDS = new Set<IntentKind>(['work', 'rest', 'idle', 'return', 'sip', 'stretch', 'phone', 'read']);

/**
 * How long to stay put once an activity starts. Desk sits are LONG — the old
 * uniform 4–12s dwell (plus a bug that re-rolled the decision every tick
 * while already at the desk) made everyone orbit the office all day, which
 * reads as aimless. Real people sit for minutes and run errands rarely.
 */
function dwellUntil(kind: IntentKind, trait: Trait, now: number): number {
  if (DESK_KINDS.has(kind)) return now + (16_000 + Math.random() * 34_000) * trait.restless;
  return now + 6_000 + Math.random() * 9_000;
}

const COFFEE: Pt = { x: 346, y: 116 };
const PLANT: Pt = { x: 50, y: 106 };
const WINDOW: Pt = { x: 322, y: 96 };
const BOARD: Pt = { x: 70, y: 92 };

const PAPER = '#e6eaf4';

/**
 * Small props/gestures for whatever the character is doing right now — a mug
 * that periodically lifts for a sip, a marker at the whiteboard, a watering
 * can that pours, or the deliverable carried during a hand-off.
 */
function activityOverlay(kind: IntentKind, actFrame: number, moving: boolean): Accessory {
  if (moving) {
    return kind === 'handoff'
      ? [
          { x: 12, y: 11, c: PAPER },
          { x: 13, y: 11, c: PAPER },
          { x: 12, y: 12, c: '#c3cade' },
          { x: 13, y: 12, c: PAPER },
        ]
      : [];
  }
  switch (kind) {
    case 'coffee': {
      const sipping = actFrame % 26 < 8;
      return sipping
        ? [
            { x: 10, y: 6, c: '#e7ecf7' },
            { x: 10, y: 5, c: '#8f5a3c' },
          ]
        : [
            { x: 13, y: 11, c: '#e7ecf7' },
            { x: 13, y: 10, c: '#8f5a3c' },
          ];
    }
    case 'board': {
      const up = actFrame % 18 < 9;
      const y = up ? 7 : 8;
      return [
        { x: 13, y, c: '#eec6a0' },
        { x: 14, y: y - 1, c: '#c96f4a' },
      ];
    }
    case 'plant': {
      const can: Accessory = [
        { x: 12, y: 10, c: '#8fb6d8' },
        { x: 13, y: 10, c: '#8fb6d8' },
        { x: 13, y: 11, c: '#7aa3c6' },
      ];
      return actFrame % 24 < 12
        ? [...can, { x: 14, y: 12, c: '#9fd0ee' }, { x: 14, y: 13, c: '#9fd0ee' }]
        : can;
    }
    case 'sip': {
      // own desk mug: mostly resting, lifted for a slow sip now and then
      const sipping = actFrame % 34 < 7;
      return sipping
        ? [
            { x: 10, y: 6, c: '#dfe4f0' },
            { x: 10, y: 5, c: '#8f5a3c' },
          ]
        : [{ x: 12, y: 11, c: '#dfe4f0' }];
    }
    case 'stretch': {
      // both arms up over the head, alternating a pixel of reach
      const up = actFrame % 16 < 8 ? 0 : 1;
      return [
        { x: 4, y: 3 - up, c: '#eec6a0' },
        { x: 4, y: 4 - up, c: '#eec6a0' },
        { x: 11, y: 3 - up, c: '#eec6a0' },
        { x: 11, y: 4 - up, c: '#eec6a0' },
      ];
    }
    case 'phone': {
      // small screen glow near the lap, flickering as they scroll
      const bright = actFrame % 10 < 5;
      return [
        { x: 11, y: 11, c: '#1c2030' },
        { x: 11, y: 10, c: bright ? '#9fd0ee' : '#6f9fc0' },
      ];
    }
    case 'read': {
      // a held sheet of paper, tilting slightly as pages turn
      const turn = actFrame % 40 < 4;
      return [
        { x: 11, y: 9, c: PAPER },
        { x: 12, y: 9, c: turn ? '#c3cade' : PAPER },
        { x: 11, y: 10, c: PAPER },
        { x: 12, y: 10, c: PAPER },
      ];
    }
    default:
      return [];
  }
}

function stageToState(status: StageUiStatus | undefined): AgentUiState {
  switch (status) {
    case 'running':
      return 'working';
    case 'done':
      return 'done';
    case 'failed':
      return 'failed';
    default:
      return 'idle';
  }
}

/** Status dot colours, from the shared token set (see index.css). */
const DOT_TOKEN: Record<AgentUiState, string> = {
  idle: 'var(--text-4)',
  working: 'var(--accent-hi)',
  done: 'var(--ok)',
  failed: 'var(--danger)',
  sleeping: 'var(--accent)',
};

/* ------------------------------ pixel room ------------------------------ */

/** Role-specific clutter that sits on the right of each desk. */
function DeskProp({ name, x, y }: { name: string; x: number; y: number }) {
  switch (name) {
    case 'ceo': // desk nameplate + a single decisive coffee
      return (
        <g>
          <rect x={x + 14} y={y - 3} width={13} height={3} fill="#8a6b3f" />
          <rect x={x + 15} y={y - 2} width={11} height={1} fill="#e6d9b8" />
          <rect x={x + 16} y={y - 8} width={5} height={5} fill="#dfe4f0" />
          <rect x={x + 17} y={y - 9} width={3} height={1} fill="#8f5a3c" />
        </g>
      );
    case 'pm': // kanban mini-board + sticky notes
      return (
        <g>
          <rect x={x + 14} y={y - 9} width={12} height={8} fill="#e6eaf4" />
          <rect x={x + 15} y={y - 8} width={3} height={2} fill="#e8c85a" />
          <rect x={x + 19} y={y - 8} width={3} height={2} fill="#8fd0a8" />
          <rect x={x + 23} y={y - 8} width={2} height={2} fill="#e89bb0" />
          <rect x={x + 15} y={y - 5} width={3} height={2} fill="#7fa9d8" />
          <rect x={x + 19} y={y - 5} width={3} height={2} fill="#e8c85a" />
          <rect x={x + 15} y={y - 1} width={7} height={1} fill="#9aa3bf" />
        </g>
      );
    case 'backend': // laptop as a second screen + energy drink
      return (
        <g>
          <rect x={x + 14} y={y - 8} width={11} height={7} fill="#2b3040" />
          <rect x={x + 15} y={y - 7} width={9} height={5} fill="#5f89b8" />
          <rect x={x + 15} y={y - 6} width={6} height={1} fill="#cfe4ff" />
          <rect x={x + 15} y={y - 4} width={4} height={1} fill="#9fc4ee" />
          <rect x={x + 13} y={y - 1} width={13} height={2} fill="#3c4356" />
          <rect x={x + 10} y={y - 5} width={3} height={5} fill="#4ab07a" />
          <rect x={x + 10} y={y - 5} width={3} height={1} fill="#77d6a4" />
        </g>
      );
    case 'frontend': // colour swatches + stylus
      return (
        <g>
          <rect x={x + 14} y={y - 3} width={12} height={4} fill="#2e3446" />
          {['#e07a9a', '#6fc3d8', '#e6c877', '#8fd0a8'].map((c, i) => (
            <rect key={c} x={x + 15 + i * 3} y={y - 2} width={2} height={2} fill={c} />
          ))}
          <rect x={x + 16} y={y - 6} width={8} height={1} fill="#cfd6e6" />
          <rect x={x + 23} y={y - 6} width={2} height={1} fill="#c96f4a" />
        </g>
      );
    case 'techlead': // dual reading: an open book + magnifier
      return (
        <g>
          <rect x={x + 14} y={y - 3} width={6} height={3} fill="#e6eaf4" />
          <rect x={x + 20} y={y - 3} width={6} height={3} fill="#dfe4f0" />
          <rect x={x + 19} y={y - 3} width={1} height={3} fill="#9aa3bf" />
          <rect x={x + 15} y={y - 2} width={4} height={1} fill="#9aa3bf" />
          <rect x={x + 21} y={y - 2} width={4} height={1} fill="#9aa3bf" />
          <rect x={x + 22} y={y - 8} width={4} height={4} fill="#bfe9db" />
          <rect x={x + 23} y={y - 7} width={2} height={2} fill="#3f9e82" />
          <rect x={x + 24} y={y - 4} width={1} height={3} fill="#6b4423" />
        </g>
      );
    case 'designer': // drawing tablet + pen cup
      return (
        <g>
          <rect x={x + 13} y={y - 4} width={10} height={5} fill="#2e3446" />
          <rect x={x + 14} y={y - 3} width={8} height={3} fill="#cfd6e6" />
          <rect x={x + 16} y={y - 2} width={3} height={1} fill="#c99a3f" />
          <rect x={x + 24} y={y - 5} width={3} height={6} fill="#3c4356" />
          <rect x={x + 24} y={y - 8} width={1} height={3} fill="#e6c877" />
          <rect x={x + 26} y={y - 7} width={1} height={2} fill="#e07a9a" />
        </g>
      );
    case 'qa': // clipboard with ticks + a bug jar
      return (
        <g>
          <rect x={x + 14} y={y - 7} width={8} height={8} fill="#e6eaf4" />
          <rect x={x + 16} y={y - 8} width={4} height={2} fill="#9aa3bf" />
          <rect x={x + 15} y={y - 5} width={2} height={1} fill="#4ab07a" />
          <rect x={x + 15} y={y - 3} width={2} height={1} fill="#4ab07a" />
          <rect x={x + 15} y={y - 1} width={2} height={1} fill="#c4544f" />
          <rect x={x + 23} y={y - 5} width={4} height={5} fill="#bfe2f5" />
          <rect x={x + 24} y={y - 6} width={2} height={1} fill="#8fa3b8" />
          <rect x={x + 24} y={y - 3} width={1} height={1} fill="#241a2b" />
        </g>
      );
    case 'devops': // mini server rack with blinking-ish LEDs
      return (
        <g>
          <rect x={x + 14} y={y - 9} width={10} height={9} fill="#2b303f" />
          <rect x={x + 15} y={y - 8} width={8} height={2} fill="#3c4356" />
          <rect x={x + 15} y={y - 5} width={8} height={2} fill="#3c4356" />
          <rect x={x + 15} y={y - 2} width={8} height={1} fill="#3c4356" />
          <rect x={x + 21} y={y - 8} width={1} height={1} fill="#6fd08a" />
          <rect x={x + 21} y={y - 5} width={1} height={1} fill="#e6c02a" />
          <rect x={x + 19} y={y - 8} width={1} height={1} fill="#6fd08a" className="anim-screen" />
        </g>
      );
    default:
      return null;
  }
}

/** Everything behind the person: chair, drawers, monitor, cabling. */
const DeskBack = memo(function DeskBack({ x, y, on }: { x: number; y: number; on: boolean }) {
  return (
    <g>
      <ellipse cx={x} cy={y + 15} rx={29} ry={3} fill="rgba(0,0,0,0.28)" />

      {/* task chair: tall padded back, seat, gas post, star base + castors */}
      <rect x={x - 9} y={y - 17} width={18} height={12} fill="#39405a" />
      <rect x={x - 7} y={y - 15} width={14} height={8} fill="#4a5273" />
      <rect x={x - 7} y={y - 15} width={14} height={1} fill="#5b648a" />
      <rect x={x - 11} y={y - 5} width={22} height={3} fill="#39405a" />
      <rect x={x - 1} y={y - 2} width={2} height={7} fill="#2c3040" />
      <rect x={x - 10} y={y + 5} width={20} height={2} fill="#2c3040" />
      <rect x={x - 11} y={y + 7} width={3} height={2} fill="#20242f" />
      <rect x={x + 8} y={y + 7} width={3} height={2} fill="#20242f" />

      {/* monitor, set to the left so it never hides a face */}
      <rect x={x - 25} y={y - 20} width={19} height={14} fill="#1e222b" />
      <rect x={x - 23} y={y - 18} width={15} height={10} fill={on ? '#7cc0f5' : '#39414f'} className={on ? 'anim-screen' : undefined} />
      {on && (
        <g className="anim-screen">
          <rect x={x - 22} y={y - 17} width={7} height={1} fill="#e6f4ff" />
          <rect x={x - 22} y={y - 15} width={11} height={1} fill="#c2e2ff" />
          <rect x={x - 22} y={y - 13} width={5} height={1} fill="#e6f4ff" />
          <rect x={x - 22} y={y - 11} width={9} height={1} fill="#a8d5ff" />
        </g>
      )}
      <rect x={x - 8} y={y - 19} width={1} height={12} fill="#2c313d" />
      <rect x={x - 17} y={y - 7} width={2} height={1} fill="#6fd08a" />
      <rect x={x - 17} y={y - 6} width={3} height={4} fill="#1e222b" />
      <rect x={x - 21} y={y - 2} width={11} height={2} fill="#252a35" />
      {/* sticky note on the bezel */}
      <rect x={x - 9} y={y - 16} width={4} height={4} fill="#e8c85a" />
      {/* cable down to the floor */}
      <rect x={x - 16} y={y + 6} width={1} height={9} fill="#20242f" />
    </g>
  );
});

/** Everything in front of the person: the desktop and what is on it. */
const DeskFront = memo(function DeskFront({ name, x, y }: { name: string; x: number; y: number }) {
  return (
    <g shapeRendering="crispEdges">
      {/* desktop slab */}
      <rect x={x - 27} y={y} width={54} height={2} fill="#b08c5e" />
      <rect x={x - 27} y={y + 2} width={54} height={3} fill="#7d6141" />
      <rect x={x - 27} y={y + 5} width={54} height={1} fill="#4a3728" />
      {/* left leg + right drawer unit */}
      <rect x={x - 25} y={y + 6} width={3} height={10} fill="#4f3d29" />
      <rect x={x + 9} y={y + 6} width={17} height={10} fill="#5d4530" />
      <rect x={x + 10} y={y + 7} width={15} height={3} fill="#6d5238" />
      <rect x={x + 10} y={y + 11} width={15} height={3} fill="#6d5238" />
      <rect x={x + 15} y={y + 8} width={5} height={1} fill="#3a2b1e" />
      <rect x={x + 15} y={y + 12} width={5} height={1} fill="#3a2b1e" />
      {/* mug */}
      <rect x={x - 24} y={y - 5} width={5} height={5} fill="#dfe4f0" />
      <rect x={x - 19} y={y - 4} width={1} height={2} fill="#dfe4f0" />
      <rect x={x - 23} y={y - 5} width={3} height={1} fill="#8f5a3c" />
      {/* keyboard + mousepad + mouse */}
      <rect x={x - 10} y={y - 4} width={18} height={5} fill="#2b3040" />
      <rect x={x - 9} y={y - 3} width={16} height={1} fill="#49506a" />
      <rect x={x - 9} y={y - 1} width={16} height={1} fill="#3d4459" />
      <rect x={x + 9} y={y - 2} width={7} height={3} fill="#242835" />
      <rect x={x + 11} y={y - 3} width={3} height={4} fill="#8b93ad" />
      <DeskProp name={name} x={x} y={y} />
    </g>
  );
});

const Room = memo(function Room({ activeKey }: { activeKey: string }) {
  const activeDesks = useMemo(() => new Set(activeKey ? activeKey.split(',') : []), [activeKey]);
  const floor = useMemo(() => {
    const out: ReactElement[] = [];
    for (let y = FLOOR_Y; y < H; y += 16) {
      for (let x = 0; x < W; x += 16) {
        const alt = (x / 16 + y / 16) % 2 === 0;
        out.push(<rect key={`t${x}-${y}`} x={x} y={y} width={16} height={16} fill={alt ? '#2d2643' : '#28223c'} />);
        out.push(<rect key={`s${x}-${y}`} x={x} y={y} width={16} height={1} fill="#221d36" opacity={0.45} />);
        out.push(<rect key={`v${x}-${y}`} x={x} y={y} width={1} height={16} fill="#221d36" opacity={0.25} />);
      }
    }
    return out;
  }, []);

  return (
    <g shapeRendering="crispEdges">
      {/* wall */}
      <rect x={0} y={0} width={W} height={FLOOR_Y} fill="#282343" />
      <rect x={0} y={54} width={W} height={16} fill="#231e3a" />
      <rect x={0} y={54} width={W} height={1} fill="#3a3457" />
      <rect x={0} y={FLOOR_Y - 6} width={W} height={6} fill="#1b1730" />
      {floor}

      {/* lamp glow pools on the floor */}
      {[96, 288].map((lx) => (
        <ellipse key={`pool${lx}`} cx={lx} cy={104} rx={54} ry={26} fill="#ffe9a8" opacity={0.12} className="anim-glow" />
      ))}

      {/* rug */}
      <rect x={138} y={130} width={108} height={26} fill="#2f2c3f" />
      <rect x={142} y={132} width={100} height={22} fill="#343047" />
      <rect x={150} y={137} width={84} height={12} fill="#2f2c3f" />
      {[140, 148, 156, 164, 172, 180, 188, 196, 204, 212, 220, 228, 236].map((fx) => (
        <rect key={`fr${fx}`} x={fx} y={156} width={4} height={2} fill="#2b2839" />
      ))}

      {/* ceiling lamps */}
      {[96, 288].map((lx) => (
        <g key={`lamp${lx}`}>
          <rect x={lx - 1} y={0} width={2} height={8} fill="#3a3f57" />
          <rect x={lx - 10} y={8} width={20} height={4} fill="#4a5069" />
          <rect x={lx - 8} y={12} width={16} height={2} fill="#f6e6ad" />
          <rect x={lx - 6} y={14} width={12} height={1} fill="#f6e6ad" opacity={0.5} />
        </g>
      ))}

      {/* whiteboard + sticky notes */}
      <rect x={30} y={14} width={78} height={44} fill="#4a4f63" />
      <rect x={33} y={17} width={72} height={38} fill="#dfe3ee" />
      <rect x={38} y={23} width={34} height={2} fill="#6f7ba0" />
      <rect x={38} y={29} width={50} height={2} fill="#6f7ba0" />
      <rect x={38} y={35} width={26} height={2} fill="#95a0c0" />
      <rect x={38} y={41} width={42} height={2} fill="#95a0c0" />
      <rect x={86} y={20} width={8} height={8} fill="#f2d98a" />
      <rect x={95} y={30} width={8} height={8} fill="#a8dcc0" />
      <rect x={86} y={40} width={8} height={8} fill="#f0a9a4" />
      <rect x={94} y={50} width={11} height={3} fill="#c96f4a" />

      {/* door */}
      <rect x={118} y={16} width={48} height={54} fill="#3c3145" />
      <rect x={121} y={19} width={42} height={51} fill="#5a4536" />
      <rect x={125} y={23} width={34} height={20} fill="#4b3a2c" />
      <rect x={125} y={47} width={34} height={19} fill="#4b3a2c" />
      <rect x={156} y={44} width={3} height={3} fill="#d8c07a" />

      {/* AC unit above the door, with a lazy breeze */}
      <rect x={126} y={3} width={32} height={7} fill="#4a5069" />
      <rect x={128} y={5} width={28} height={2} fill="#39405a" />
      <rect x={129} y={8} width={26} height={1} fill="#2c3040" />
      <rect x={152} y={4} width={2} height={1} fill="#6fd08a" />
      <g className="anim-steam">
        <rect x={132} y={12} width={2} height={1} fill="#9fd0ee" opacity={0.5} />
        <rect x={144} y={14} width={2} height={1} fill="#9fd0ee" opacity={0.4} />
      </g>

      {/* coat stand by the door — one jacket per early bird */}
      <rect x={170} y={44} width={2} height={44} fill="#5a4536" />
      <rect x={166} y={44} width={10} height={2} fill="#5a4536" />
      <rect x={166} y={86} width={10} height={2} fill="#4a3626" />
      <rect x={164} y={48} width={6} height={9} fill="#e07a9a" />
      <rect x={165} y={57} width={4} height={2} fill="#c56585" />
      <rect x={174} y={48} width={6} height={11} fill="#6fc3d8" />
      <rect x={175} y={59} width={4} height={2} fill="#58a8bd" />

      {/* wall clock */}
      <rect x={176} y={18} width={18} height={18} fill="#3a3f5c" />
      <rect x={178} y={20} width={14} height={14} fill="#eef1f8" />
      <rect x={184} y={22} width={2} height={6} fill="#3a3f5c" />
      <rect x={184} y={26} width={6} height={2} fill="#3a3f5c" />

      {/* wall calendar with a marked deadline */}
      <rect x={196} y={22} width={9} height={13} fill="#cfd6e6" />
      <rect x={196} y={22} width={9} height={3} fill="#c96f4a" />
      <rect x={198} y={27} width={2} height={2} fill="#8b93ad" />
      <rect x={201} y={27} width={2} height={2} fill="#8b93ad" />
      <rect x={198} y={30} width={2} height={2} fill="#8b93ad" />
      <rect x={201} y={30} width={2} height={2} fill="#e05252" />

      {/* bookshelf */}
      <rect x={206} y={20} width={40} height={38} fill="#4a3626" />
      <rect x={208} y={22} width={36} height={34} fill="#2e2419" />
      {[24, 34, 44].map((sy) => (
        <rect key={`shelf${sy}`} x={208} y={sy + 8} width={36} height={2} fill="#4a3626" />
      ))}
      {[
        [210, 24, '#c96f4a'],
        [214, 24, '#7fa9d8'],
        [218, 24, '#8fc79a'],
        [223, 24, '#d8b26a'],
        [210, 34, '#a78fd8'],
        [215, 34, '#c96f4a'],
        [228, 44, '#7fa9d8'],
        [233, 44, '#8fc79a'],
      ].map(([bx, by, c], i) => (
        <rect key={`bk${i}`} x={bx as number} y={by as number} width={3} height={8} fill={c as string} />
      ))}

      {/* framed poster */}
      <rect x={252} y={22} width={18} height={26} fill="#4a4f63" />
      <rect x={254} y={24} width={14} height={22} fill="#2c3352" />
      <rect x={256} y={38} width={10} height={6} fill="#3f6ea8" />
      <rect x={258} y={28} width={4} height={4} fill="#e6c877" />

      {/* night window with skyline */}
      <rect x={274} y={12} width={84} height={46} fill="#3a3f5c" />
      <rect x={277} y={15} width={78} height={40} fill="#0d1a38" />
      {[
        [284, 20],
        [302, 26],
        [332, 19],
        [346, 33],
        [294, 40],
      ].map(([sx, sy], i) => (
        <rect key={`st${i}`} x={sx} y={sy} width={2} height={2} fill="#cdd6f4" opacity={0.9} />
      ))}
      <rect x={336} y={20} width={10} height={10} fill="#eef1f8" />
      <rect x={338} y={22} width={3} height={3} fill="#d6dcee" />
      {[
        [279, 44, 8, 11],
        [289, 40, 6, 15],
        [297, 46, 10, 9],
        [309, 38, 7, 17],
        [318, 44, 9, 11],
        [329, 41, 6, 14],
        [337, 47, 12, 8],
      ].map(([bx, by, bw, bh], i) => (
        <rect key={`bl${i}`} x={bx} y={by} width={bw} height={bh} fill="#161f3d" />
      ))}
      {[
        [281, 47],
        [291, 43],
        [311, 41],
        [320, 47],
        [331, 44],
      ].map(([lx, ly], i) => (
        <rect key={`wl${i}`} x={lx} y={ly} width={2} height={2} fill="#f2d98a" opacity={0.8} />
      ))}
      <rect x={315} y={15} width={2} height={40} fill="#3a3f5c" />
      <rect x={277} y={33} width={78} height={2} fill="#3a3f5c" />
      <rect x={270} y={56} width={92} height={4} fill="#4a4f63" />

      {/* coffee corner */}
      <ellipse cx={348} cy={96} rx={22} ry={4} fill="rgba(0,0,0,0.25)" />
      <rect x={332} y={86} width={34} height={6} fill="#7d6141" />
      <rect x={332} y={92} width={34} height={3} fill="#4f3d29" />
      <rect x={338} y={62} width={24} height={26} fill="#3c4055" />
      <rect x={338} y={62} width={24} height={2} fill="#4d5470" />
      <rect x={341} y={66} width={18} height={9} fill="#171a26" />
      <rect x={341} y={77} width={4} height={3} fill="#c96f4a" />
      <rect x={347} y={77} width={4} height={3} fill="#6f7ba0" />
      <rect x={353} y={77} width={4} height={3} fill="#8fc79a" />
      <rect x={345} y={81} width={8} height={5} fill="#e7ecf7" />
      <rect x={346} y={79} width={6} height={2} fill="#8f5a3c" />
      {/* steam */}
      <g className="anim-steam">
        <rect x={347} y={75} width={2} height={2} fill="#e7ecf7" />
        <rect x={350} y={73} width={2} height={2} fill="#e7ecf7" />
      </g>

      {/* water cooler */}
      <ellipse cx={14} cy={144} rx={12} ry={3} fill="rgba(0,0,0,0.25)" />
      <rect x={6} y={112} width={16} height={12} fill="#8fd0e6" />
      <rect x={8} y={114} width={12} height={8} fill="#b6e4f2" />
      <rect x={5} y={124} width={18} height={20} fill="#e2e7f2" />
      <rect x={9} y={130} width={10} height={4} fill="#6f7ba0" />
      <rect x={11} y={134} width={2} height={3} fill="#4a5266" />

      {/* printer on a low cabinet */}
      <ellipse cx={352} cy={148} rx={18} ry={4} fill="rgba(0,0,0,0.25)" />
      <rect x={336} y={130} width={32} height={18} fill="#4a3626" />
      <rect x={336} y={130} width={32} height={2} fill="#5f4732" />
      <rect x={340} y={116} width={24} height={14} fill="#3c4256" />
      <rect x={343} y={119} width={18} height={4} fill="#232838" />
      <rect x={343} y={126} width={18} height={3} fill="#e6eaf4" />
      <rect x={358} y={120} width={3} height={2} fill="#8fc79a" />

      {/* trash bin */}
      <rect x={300} y={92} width={10} height={12} fill="#3a4152" />
      <rect x={299} y={90} width={12} height={2} fill="#4a5266" />

      {/* mini fridge next to the coffee corner */}
      <rect x={316} y={98} width={13} height={17} fill="#d8dde8" />
      <rect x={316} y={98} width={13} height={2} fill="#e8ecf4" />
      <rect x={317} y={104} width={11} height={1} fill="#aab2c4" />
      <rect x={326} y={100} width={1} height={3} fill="#8b93ad" />
      <rect x={326} y={106} width={1} height={5} fill="#8b93ad" />
      <rect x={318} y={99} width={4} height={3} fill="#8fd0a8" />

      {/* potted plants */}
      <rect x={26} y={96} width={18} height={12} fill="#8a5a33" />
      <rect x={26} y={96} width={18} height={2} fill="#a8703f" />
      <rect x={33} y={84} width={3} height={13} fill="#3f9e6a" />
      <rect x={27} y={87} width={6} height={3} fill="#3f9e6a" />
      <rect x={36} y={90} width={6} height={3} fill="#4ab07a" />
      <rect x={29} y={82} width={4} height={4} fill="#4ab07a" />
      <rect x={37} y={83} width={5} height={4} fill="#3f9e6a" />
      <rect x={264} y={100} width={12} height={9} fill="#8a5a33" />
      <rect x={268} y={92} width={3} height={9} fill="#3f9e6a" />
      <rect x={265} y={94} width={4} height={3} fill="#4ab07a" />
      <rect x={271} y={95} width={4} height={3} fill="#3f9e6a" />

      {ROSTER.filter((p) => p.name !== 'cleaner').map((p) => (
        <DeskBack key={`deskb-${p.name}`} x={p.desk.x} y={p.desk.y} on={activeDesks.has(p.name)} />
      ))}
    </g>
  );
});

/** Desk fronts render *after* the characters so a seated person is tucked in behind their desk. */
const DeskFronts = memo(function DeskFronts() {
  return (
    <g>
      {ROSTER.filter((p) => p.name !== 'cleaner').map((p) => (
        <DeskFront key={`deskf-${p.name}`} name={p.name} x={p.desk.x} y={p.desk.y} />
      ))}
    </g>
  );
});

/* ------------------------------ the office ------------------------------ */

/** Office-flavoured wording for the same three states the status bar shows. */
const OFFICE_LABEL: Record<TeamActivity, string> = {
  working: '근무 중',
  sleeping: '휴식 중',
  idle: '자리 지키는 중',
};

export function CharacterOffice() {
  const stages = useRunStore((s) => s.stages);
  const quota = useRunStore((s) => s.quota);
  const artifacts = useRunStore((s) => s.artifacts);
  const tasks = useRunStore((s) => s.tasks);
  const currentRun = useRunStore((s) => s.currentRun);
  const team = selectTeamState({ tasks, quota, currentRun });
  const sleeping = quota?.sleeping ?? false;

  const stateOf = (name: string): AgentUiState => {
    const raw = stageToState(stages.find((s) => s.stage === name)?.status);
    return sleeping && (raw === 'working' || raw === 'failed') ? 'sleeping' : raw;
  };
  const stateRef = useRef(stateOf);
  stateRef.current = stateOf;

  const [movers, setMovers] = useState<Record<string, Mover>>(loadMovers);
  const visible = usePageVisible();

  // Persist the scene so a reload resumes it instead of restarting it. Written
  // on a slow timer (the 130ms tick would thrash localStorage) plus on the way
  // out, which is the case that actually matters for a refresh.
  const moversRef = useRef(movers);
  moversRef.current = movers;
  useEffect(() => {
    const save = () => {
      try {
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify({ savedAt: Date.now(), movers: moversRef.current }),
        );
      } catch {
        /* private mode / quota — the office just cold-starts next time */
      }
    };
    const id = visible ? setInterval(save, 2_000) : undefined;
    window.addEventListener('pagehide', save);
    return () => {
      if (id) clearInterval(id);
      window.removeEventListener('pagehide', save);
      save();
    };
  }, [visible]);

  function decide(p: Persona, prev: Intent): { pt: Pt; intent: Intent } {
    if (prev.kind === 'handoff') return { pt: p.desk, intent: { kind: 'return', label: '자리로 돌아가는 중' } };

    const trait = traitOf(p.name);

    // Most of the time, people stay in their chair and do something small.
    // Only ~1 in 4 decisions is an actual errand — and coming back from one
    // (prev is an away-kind) always sits back down first, so nobody chains
    // coffee → window → plant like a tourist.
    const wasAway = !DESK_KINDS.has(prev.kind);
    if (wasAway) return { pt: p.desk, intent: { kind: 'return', label: '자리로 돌아가는 중' } };
    // The cleaner has no desk to sit at — always send them on the move.
    if (p.name !== 'cleaner' && Math.random() < 0.72) {
      const deskChoices: Intent[] = [
        { kind: 'sip', label: '커피 홀짝이는 중' },
        { kind: 'stretch', label: '기지개 켜는 중' },
        { kind: 'phone', label: '휴대폰 잠깐 보는 중' },
        { kind: 'read', label: '문서 읽는 중' },
        { kind: 'idle', label: '자리에서 쉬는 중' },
      ];
      return { pt: p.desk, intent: deskChoices[Math.floor(Math.random() * deskChoices.length)] };
    }

    const others = ROSTER.filter((o) => o.name !== p.name);
    const mate = others[Math.floor(Math.random() * others.length)];
    const options: { pt: Pt; intent: Intent }[] = [
      { pt: COFFEE, intent: { kind: 'coffee', label: '커피 한 잔' } },
      { pt: WINDOW, intent: { kind: 'window', label: '창밖 보는 중' } },
      { pt: PLANT, intent: { kind: 'plant', label: '화분에 물 주는 중' } },
      { pt: BOARD, intent: { kind: 'board', label: '아이디어 정리' } },
      {
        // Beside the desk, clear of the slab — standing on it is what this
        // whole collision pass exists to stop.
        pt: { x: mate.desk.x - (DESK_RECT.halfW + 6), y: mate.desk.y },
        intent: { kind: 'chat', label: `${withParticle(mate.role, '과', '와')} 얘기 중` },
      },
    ];
    // favourites get a second ticket in the draw
    const pool = options.concat(options.filter((o) => trait.favorites.includes(o.intent.kind)));
    const pick = pool[Math.floor(Math.random() * pool.length)];
    // Shared spots get a personal offset so nobody stands on the same pixel,
    // plus a little per-trip jitter — standing on an identical pixel every
    // single visit is another thing that reads as scripted.
    const shared = pick.intent.kind !== 'chat';
    const pt = shared
      ? { x: pick.pt.x + trait.spot.x + jitter(7), y: pick.pt.y + trait.spot.y + jitter(5) }
      : { x: pick.pt.x + jitter(5), y: pick.pt.y + jitter(4) };
    // The cleaner walks the same routes but is tidying, not socialising — keep
    // the destination (for the walk + animation) but relabel what they're doing.
    if (p.name === 'cleaner') {
      return { pt, intent: { kind: pick.intent.kind, label: '청소하는 중' } };
    }
    return { pt, intent: pick.intent };
  }

  useEffect(() => {
    // The office is decoration. While the tab is hidden there is nothing to
    // animate for, so the timer stops entirely rather than computing seven
    // people's movement 7.7x a second all night.
    if (!visible) return;

    // Everyone's waitUntil is wall-clock, so after a long hidden stretch they
    // are all overdue and would set off on the same tick. Re-stagger first —
    // the same synchronised-exodus problem the localStorage restore has.
    setMovers((prev) => {
      const now = Date.now();
      let changed = false;
      const next: Record<string, Mover> = {};
      for (const p of ROSTER) {
        const m = prev[p.name];
        if (m.waitUntil < now) {
          next[p.name] = { ...m, waitUntil: now + 800 + Math.random() * 9_000 };
          changed = true;
        } else {
          next[p.name] = m;
        }
      }
      return changed ? next : prev;
    });

    const id = setInterval(() => {
      const now = Date.now();
      setMovers((prev) => {
        const next: Record<string, Mover> = {};
        for (const p of ROSTER) {
          const m = { ...prev[p.name] };
          const st = stateRef.current(p.name);

          const finalOf = (mv: Mover): Pt =>
            mv.path.length ? mv.path[mv.path.length - 1] : { x: mv.tx, y: mv.ty };
          const setDest = (mv: Mover, pt: Pt, intent: Intent) => {
            const legs = routeTo({ x: mv.x, y: mv.y }, pt);
            // No route means the target is walled in. Staying put is correct —
            // the alternative is walking through the desk that blocked it.
            if (legs.length === 0) {
              mv.waitUntil = Date.now() + 2_000 + Math.random() * 4_000;
              return;
            }
            mv.tx = legs[0].x;
            mv.ty = legs[0].y;
            mv.path = legs.slice(1);
            mv.intent = intent;
            mv.accel = 0;
          };

          if (st === 'working' && m.intent.kind !== 'handoff') {
            const f = finalOf(m);
            if (Math.hypot(f.x - p.desk.x, f.y - p.desk.y) > 2) {
              setDest(m, p.desk, { kind: 'work', label: '자리로 돌아가는 중' });
            } else if (m.intent.kind !== 'work' || m.intent.label !== '작업 중') {
              m.intent = { kind: 'work', label: '작업 중' };
            }
          } else if (st === 'sleeping') {
            const f = finalOf(m);
            if (Math.hypot(f.x - p.desk.x, f.y - p.desk.y) > 2) {
              setDest(m, p.desk, { kind: 'rest', label: '자리로 돌아가는 중' });
            } else if (m.intent.kind !== 'rest' || m.intent.label !== '쉬는 중') {
              m.intent = { kind: 'rest', label: '쉬는 중' };
            }
          }

          const trait = traitOf(p.name);
          const dx = m.tx - m.x;
          const dy = m.ty - m.y;
          const dist = Math.hypot(dx, dy);

          if (m.pauseTicks > 0) {
            // mid-walk beat: a glance around, or settling after a turn
            m.pauseTicks -= 1;
            m.frame = 0;
            next[p.name] = m;
            continue;
          }

          if (dist > 0.5) {
            m.accel = Math.min(1, m.accel + 0.18 + trait.pace * 0.05);
            // Smoothstep into the final leg instead of a linear ramp — a
            // straight-line decel is the tell that something is on rails.
            let arrive = 1;
            if (m.path.length === 0 && dist < 22) {
              const t = dist / 22;
              arrive = 0.3 + 0.7 * (t * t * (3 - 2 * t));
            }
            // Two out-of-phase waves read as an uneven human pace; a single
            // sine is a visibly regular pulse.
            const wobble =
              1 +
              Math.sin(m.step * 0.32 + m.phase) * 0.07 +
              Math.sin(m.step * 0.113 + m.phase * 2.3) * 0.05;
            const speed =
              BASE_STEP * (SPEED[m.intent.kind] ?? 1) * trait.pace * m.accel * arrive * wobble;

            // occasionally stop for a beat on a long walk
            if (dist > 26 && Math.random() < 0.012) {
              m.pauseTicks = 2 + Math.floor(Math.random() * 4);
              m.frame = 0;
              next[p.name] = m;
              continue;
            }

            if (dist <= speed) {
              m.x = m.tx;
              m.y = m.ty;
              if (m.path.length) {
                const nxt = m.path[0];
                m.path = m.path.slice(1);
                m.tx = nxt.x;
                m.ty = nxt.y;
              } else {
                m.frame = 0;
                m.step = 0;
                m.accel = 0;
                m.actFrame = 0;
                m.waitUntil = dwellUntil(m.intent.kind, trait, now);
              }
            } else {
              m.x += (dx / dist) * speed;
              m.y += (dy / dist) * speed;
              if (Math.abs(dx) > 0.6) {
                const facingNow: 1 | -1 = dx < 0 ? -1 : 1;
                // pivoting costs a beat, like a real turn
                if (facingNow !== m.dir) m.pauseTicks = 1;
                m.dir = facingNow;
              }
              m.step += 1;
              const cadence = Math.max(
                2,
                Math.round((4 / ((SPEED[m.intent.kind] ?? 1) * trait.pace)) * trait.stride),
              );
              if (m.step % cadence === 0) m.frame = (m.frame % 4) + 1;
            }
          } else if (now >= m.waitUntil && st !== 'working' && st !== 'sleeping') {
            const d = decide(p, m.intent);
            setDest(m, d.pt, d.intent);
            // Already there (a desk micro-behavior chosen while seated):
            // start its dwell immediately, otherwise this branch re-rolls the
            // decision EVERY tick until a walking errand happens to win —
            // the exact "wanders all day" bug.
            if (Math.hypot(d.pt.x - m.x, d.pt.y - m.y) <= 0.5) {
              m.actFrame = 0;
              m.waitUntil = dwellUntil(d.intent.kind, trait, now);
            }
          } else if (ANIMATED_PARKED.has(m.intent.kind) || st === 'working') {
            // parked *and* doing something visible — drive its little animation
            m.actFrame += 1;
            m.step += 1;
            // Per-person cadence: a shared `% 4` had everyone's hands moving
            // in lockstep, which looked like one animation played seven times.
            const beat = 3 + (Math.round(m.phase * 2) % 3);
            if (m.step % beat === 0) m.frame = m.frame === 1 ? 0 : 1;
            // an occasional glance away from the screen
            if (st !== 'working' && Math.random() < 0.005) m.dir = m.dir === 1 ? -1 : 1;
          }

          next[p.name] = m;
        }

        // Nothing moved or animated — return the previous object so React can
        // skip the whole re-render while the office is quiet.
        const changed = ROSTER.some((p) => {
          const a = prev[p.name];
          const b = next[p.name];
          return (
            a.x !== b.x ||
            a.y !== b.y ||
            a.tx !== b.tx ||
            a.ty !== b.ty ||
            a.frame !== b.frame ||
            a.actFrame !== b.actFrame ||
            a.dir !== b.dir ||
            a.pauseTicks !== b.pauseTicks ||
            a.intent !== b.intent
          );
        });
        return changed ? next : prev;
      });
    }, TICK);
    return () => clearInterval(id);
  }, [visible]);

  const lastArtifact = artifacts[artifacts.length - 1];
  const [bubble, setBubble] = useState<{ agent: string; text: string } | null>(null);
  useEffect(() => {
    if (!lastArtifact) return;
    // Only a hand-off that just happened is acted out. On load the office is
    // handed the most recent record — often weeks old — and used to replay its
    // last hand-off every visit, so an idle team showed "팀장 · 대표에게
    // 전달하러 가는 중" with a bubble from a finished job.
    if (Date.now() - new Date(lastArtifact.createdAt).getTime() > HANDOFF_FRESH_MS) return;
    const from = lastArtifact.producedBy;
    const i = stages.findIndex((s) => s.stage === from);
    const to = i >= 0 && i + 1 < stages.length ? stages[i + 1].stage : null;
    const toPersona = ROSTER.find((p) => p.name === to);

    const summary = (lastArtifact.payload as { summary?: string } | null)?.summary ?? '';
    // First real line, markdown stripped — the raw text opened with "---" or
    // "**승인**" and the bubble showed exactly that.
    const first = markdownToLines(summary)[0] ?? '';
    setBubble({ agent: from, text: first.slice(0, 40) || '결과물을 넘겨요' });

    if (toPersona) {
      setMovers((prev) => {
        const m = prev[from];
        if (!m) return prev;
        // Stand beside the desk, not on it — far enough out to clear the slab.
        const dest = { x: toPersona.desk.x - (DESK_RECT.halfW + 6), y: toPersona.desk.y };
        const legs = routeTo({ x: m.x, y: m.y }, dest);
        if (legs.length === 0) return prev;
        return {
          ...prev,
          [from]: {
            ...m,
            tx: legs[0].x,
            ty: legs[0].y,
            path: legs.slice(1),
            intent: { kind: 'handoff', label: `${toPersona.role}에게 전달하러 가는 중` },
            waitUntil: 0,
            accel: 0,
          },
        };
      });
    }
    const t = setTimeout(() => setBubble(null), 9000);
    return () => clearTimeout(t);
  }, [lastArtifact?.id]);

  // primitive so <Room> memo compares by value instead of Set identity
  const activeKey = useMemo(
    () => ROSTER.filter((p) => stateOf(p.name) === 'working').map((p) => p.name).join(','),
    [stages, sleeping],
  );

  return (
    <section className="panel flex flex-col overflow-hidden">
      <div className="panel-head">
        <div className="min-w-0">
          <h2 className="h-title">우리 팀 사무실</h2>
          <p className="h-sub">이름 아래가 지금 하는 일이에요.</p>
        </div>
        <span className="chip" style={TEAM_CHIP[team.activity]}>
          <span className={`chip-dot ${team.activity === 'working' ? 'animate-pulse' : ''}`} />
          {OFFICE_LABEL[team.activity]}
        </span>
      </div>

      <div className="relative w-full flex-1" style={{ aspectRatio: `${W} / ${H}` }}>
        <svg viewBox={`0 0 ${W} ${H}`} className="pixel-crisp absolute inset-0 h-full w-full">
          <Room activeKey={activeKey} />

          {[...ROSTER]
            .map((p, i) => ({ p, i, m: movers[p.name] }))
            .sort((a, b) => a.m.y - b.m.y)
            .map(({ p, i, m }) => {
              const st = stateOf(p.name);
              const dxLeg = m.tx - m.x;
              const dyLeg = m.ty - m.y;
              const moving = Math.hypot(dxLeg, dyLeg) > 0.5;
              const atDesk = Math.abs(m.x - p.desk.x) < 3 && Math.abs(m.y - p.desk.y) < 3;
              const pose: Pose = moving ? 'walk' : atDesk ? (st === 'working' ? 'type' : 'sit') : 'stand';
              const yOffset = pose === 'sit' || pose === 'type' ? -13 : moving && isPassingFrame(m.frame) ? -17 : -16;
              // turn away when heading upstage, or when facing the window / whiteboard
              const facing: Facing = moving
                ? dyLeg < -1.5 && Math.abs(dyLeg) > Math.abs(dxLeg)
                  ? 'back'
                  : 'front'
                : m.intent.kind === 'window' || m.intent.kind === 'board'
                  ? 'back'
                  : 'front';
              const talking = !moving && m.intent.kind === 'chat';

              return (
                // Position moves as a CSS transform rather than an SVG
                // attribute, so the browser fills in the gap between ticks.
                //
                // The simulation runs at ~8fps (TICK), which is right for the
                // *sprite* — a walk cycle that changes frame 60 times a second
                // stops looking like pixel art. But the same 8fps applied to
                // the character's position is a jump every 130ms, and that is
                // what made the office look like it was stuttering rather than
                // walking. Interpolating only the position keeps every drawn
                // pixel exactly as authored while the movement between them
                // becomes continuous. Linear, because a walk has no easing
                // inside a single step — ease it and each tick lurches.
                <g
                  key={p.name}
                  className="mover"
                  style={{ transform: `translate(${m.x - 8}px, ${m.y + yOffset}px)` }}
                >
                  <g transform={m.dir === -1 ? 'translate(16 0) scale(-1 1)' : undefined}>
                    <AgentSprite
                      colors={p.colors}
                      accessory={p.accessory}
                      overlay={activityOverlay(m.intent.kind, m.actFrame, moving)}
                      pose={pose}
                      facing={facing}
                      frame={m.frame}
                      sleeping={st === 'sleeping'}
                      blinkDelay={i * 0.7}
                    />
                  </g>
                  {st === 'sleeping' && (
                    <text x={13} y={2} fontSize={6} fill="#a5b4fc" style={{ animation: 'pixel-zzz 2.4s infinite' }}>
                      z
                    </text>
                  )}
                  {talking && (
                    <text x={12} y={1} fontSize={7} fill="#cbd5f5" opacity={0.85}>
                      {m.actFrame % 24 < 8 ? '·' : m.actFrame % 24 < 16 ? '··' : '···'}
                    </text>
                  )}
                </g>
              );
            })}

          <DeskFronts />
        </svg>

        {ROSTER.map((p) => {
          const m = movers[p.name];
          const st = stateOf(p.name);
          return (
            <div
              key={`lbl-${p.name}`}
              className="mover-label pointer-events-none absolute -translate-x-1/2 text-center"
              style={{ left: `${(m.x / W) * 100}%`, top: `${(m.y / H) * 100}%` }}
            >
              {/* Names are words now ("서버 담당"), not abbreviations, so they
                  need more room — shrink the labels on narrow screens instead
                  of letting neighbouring desks collide. The text sits on top of
                  a busy pixel scene, so it carries its own dark shadow rather
                  than relying on whatever pixel happens to be behind it. */}
              <div
                className="flex items-center justify-center gap-1 whitespace-nowrap"
                style={{ textShadow: '0 1px 3px rgba(8,5,16,0.95), 0 0 8px rgba(8,5,16,0.8)' }}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${st === 'working' ? 'animate-pulse' : ''}`}
                  style={{ background: DOT_TOKEN[st], boxShadow: '0 0 4px rgba(8,5,16,0.9)' }}
                />
                <span
                  className="text-[8px] font-semibold sm:text-[10px]"
                  style={{ color: 'var(--text-1)' }}
                >
                  {p.role}
                </span>
              </div>
              <div
                className="whitespace-nowrap text-[7px] sm:text-[9px]"
                style={{ color: 'var(--text-3)', textShadow: '0 1px 3px rgba(8,5,16,0.95)' }}
              >
                {m.intent.label}
              </div>
            </div>
          );
        })}

        {bubble &&
          (() => {
            const m = movers[bubble.agent];
            if (!m) return null;
            return (
              <div
                className="mover-label pointer-events-none absolute w-max max-w-[170px] -translate-x-1/2 -translate-y-full rounded-lg px-2 py-1 text-[10px] leading-snug text-slate-100"
                style={{
                  background: 'rgba(38, 30, 58, 0.72)',
                  border: '1px solid rgba(255, 255, 255, 0.18)',
                  backdropFilter: 'blur(10px)',
                  WebkitBackdropFilter: 'blur(10px)',
                  boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.12), 0 8px 20px rgba(10,6,24,0.4)',
                  left: `${(m.x / W) * 100}%`,
                  top: `${((m.y - 20) / H) * 100}%`,
                }}
              >
                {bubble.text}
              </div>
            );
          })()}
      </div>
    </section>
  );
}
