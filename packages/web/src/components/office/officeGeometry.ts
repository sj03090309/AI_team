import { ROSTER } from '../../agents';

/*
 * The office floor as a walkable grid: scene size, solid desks, and the path
 * search that routes people around them. Pure — no React, no timers.
 */

/** Scene pixel grid — same units as the 16x16 characters. */
export const W = 384;
export const H = 180;
export const FLOOR_Y = 76;

export type Pt = { x: number; y: number };

/** Small random offset, so no two trips trace the exact same line. */
export const jitter = (n: number) => (Math.random() - 0.5) * n;

/* ---------------------------- solid furniture ---------------------------- */

export interface Rect {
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
export const DESK_RECT = { halfW: 28, top: -1, bottom: 17 };

/** The cleaner's spot is a corner with a mop bucket, not a desk — nothing to hit. */
export const OBSTACLES: Rect[] = ROSTER.filter((p) => p.name !== 'cleaner').map((p) => ({
  x0: p.desk.x - DESK_RECT.halfW,
  y0: p.desk.y + DESK_RECT.top,
  x1: p.desk.x + DESK_RECT.halfW,
  y1: p.desk.y + DESK_RECT.bottom,
}));

/** Walkable floor. Above FLOOR_Y is wall, and the very bottom edge is off-scene. */
export const WALK_TOP = FLOOR_Y + 8;
export const WALK_BOTTOM = H - 1;

/** Grid resolution for the path search. 2px keeps gaps between desks honest. */
export const CELL = 2;
export const GRID_W = Math.ceil(W / CELL);
export const GRID_H = Math.ceil(H / CELL);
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

export const cellIndex = (gx: number, gy: number) => gy * GRID_W + gx;
export const toCell = (v: number) => Math.min(GRID_W - 1, Math.max(0, Math.floor(v / CELL)));
export const toCellY = (v: number) => Math.min(GRID_H - 1, Math.max(0, Math.floor(v / CELL)));

export function blockedAt(x: number, y: number): boolean {
  return BLOCKED[cellIndex(toCell(x), toCellY(y))] === 1;
}

/** Every seat is inside its own desk rect, so sitting down must stay legal. */
export function isSeat(p: Pt): boolean {
  return ROSTER.some((r) => Math.abs(r.desk.x - p.x) < 3 && Math.abs(r.desk.y - p.y) < 3);
}

/** Nearest walkable point, spiralling outwards. Used when a wander target lands in a desk. */
export function nearestFree(p: Pt): Pt {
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
export function segmentClear(a: Pt, b: Pt): boolean {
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
export function gridPath(from: Pt, to: Pt): Pt[] | null {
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
export function routeTo(from: Pt, to: Pt): Pt[] {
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
