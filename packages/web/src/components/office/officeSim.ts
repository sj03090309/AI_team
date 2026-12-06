import { ROSTER, withParticle, type Persona } from '../../agents';
import type { StageUiStatus } from '../../store/runStore';
import { blockedAt, DESK_RECT, isSeat, jitter, nearestFree, routeTo, type Pt } from './officeGeometry';

/*
 * The office simulation: who is where, what they are doing, and how one
 * 130ms tick moves everyone along. Pure state transitions — the component
 * owns the timer and React state, this file owns the rules.
 */

/** Base stroll speed in scene px per tick; per-intent multipliers vary it. */
export const BASE_STEP = 2.0;
export const TICK = 130;

export type AgentUiState = 'idle' | 'working' | 'done' | 'failed' | 'sleeping';
export type IntentKind =
  | 'work' | 'rest' | 'handoff' | 'coffee' | 'window' | 'plant' | 'board' | 'chat' | 'return' | 'idle'
  // at-desk micro-behaviors — what people actually do between errands
  | 'sip' | 'stretch' | 'phone' | 'read';
export interface Intent {
  kind: IntentKind;
  label: string;
}
export interface Mover extends Pt {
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

export const STORAGE_KEY = 'aiteam.office.v1';
/** Older snapshots start the office fresh instead of resuming a stale scene. */
export const RESUME_MAX_AGE_MS = 6 * 60 * 60_000;

/** Everyone at their desk — the cold-start office. */
export function freshMovers(): Record<string, Mover> {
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
export function loadMovers(): Record<string, Mover> {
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
export const SPEED: Record<IntentKind, number> = {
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
export interface Trait {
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

export const TRAITS: Record<string, Trait> = {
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
export const DEFAULT_TRAIT: Trait = { pace: 1, stride: 1, restless: 1, favorites: [], spot: { x: 0, y: 0 } };
export const traitOf = (name: string): Trait => TRAITS[name] ?? DEFAULT_TRAIT;

/** Parked intents that keep animating (sip, write, water, chat). */
export const ANIMATED_PARKED = new Set<IntentKind>([
  'coffee', 'board', 'plant', 'chat', 'sip', 'stretch', 'phone', 'read',
]);

/** Intents that happen in the chair at one's own desk. */
export const DESK_KINDS = new Set<IntentKind>(['work', 'rest', 'idle', 'return', 'sip', 'stretch', 'phone', 'read']);

/**
 * How long to stay put once an activity starts. Desk sits are LONG — the old
 * uniform 4–12s dwell (plus a bug that re-rolled the decision every tick
 * while already at the desk) made everyone orbit the office all day, which
 * reads as aimless. Real people sit for minutes and run errands rarely.
 */
export function dwellUntil(kind: IntentKind, trait: Trait, now: number): number {
  if (DESK_KINDS.has(kind)) return now + (16_000 + Math.random() * 34_000) * trait.restless;
  return now + 6_000 + Math.random() * 9_000;
}

export const COFFEE: Pt = { x: 346, y: 116 };
export const PLANT: Pt = { x: 50, y: 106 };
export const WINDOW: Pt = { x: 322, y: 96 };
export const BOARD: Pt = { x: 70, y: 92 };

export function stageToState(status: StageUiStatus | undefined): AgentUiState {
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

/** Persists the scene so a reload resumes it (see loadMovers). */
export function saveMovers(movers: Record<string, Mover>): void {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ savedAt: Date.now(), movers }),
    );
  } catch {
    /* private mode / quota — the office just cold-starts next time */
  }
}

/** Where a person heads next once their dwell runs out. */
export function decide(p: Persona, prev: Intent): { pt: Pt; intent: Intent } {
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

/**
 * Everyone's waitUntil is wall-clock, so after a long hidden stretch they are
 * all overdue and would set off on the same tick. Re-staggers the overdue
 * ones; returns `prev` itself when nobody was overdue.
 */
export function restaggerMovers(prev: Record<string, Mover>, now: number): Record<string, Mover> {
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
}

/**
 * One simulation tick for the whole office. Returns `prev` itself when
 * nothing moved or animated, so React can skip the re-render.
 */
export function advanceMovers(
  prev: Record<string, Mover>,
  now: number,
  stateOf: (name: string) => AgentUiState,
): Record<string, Mover> {
  const next: Record<string, Mover> = {};
  for (const p of ROSTER) {
    const m = { ...prev[p.name] };
    const st = stateOf(p.name);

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

      // Also arrive when this step would leave us inside the 0.5px "already
      // there" radius: the eased final leg shrinks steps to ~0.3px, so the
      // walk used to end in that radius without ever taking this branch —
      // no dwell started, and the stale waitUntil sent them straight back
      // from the coffee machine on the next tick.
      if (dist - speed <= 0.5) {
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
}

/**
 * When the office next needs a tick (M60): `now` while anyone is walking,
 * pausing mid-walk, working, settling into a new state or doing a little
 * parked animation; otherwise the earliest time someone's dwell runs out and
 * they pick their next errand; Infinity when nobody will stir until something
 * outside changes (a stage starting, a hand-off). Until the returned time,
 * advanceMovers would hand back `prev` unchanged — so the 130 ms timer can
 * stop instead of computing seven still people eight times a second.
 */
export function officeWakeAt(
  movers: Record<string, Mover>,
  now: number,
  stateOf: (name: string) => AgentUiState,
): number {
  let wake = Infinity;
  for (const p of ROSTER) {
    const m = movers[p.name];
    if (!m) continue;
    const st = stateOf(p.name);
    // Typing at the desk animates; walking, a mid-walk beat or legs left to go move.
    if (st === 'working' || m.pauseTicks > 0 || m.path.length > 0) return now;
    if (Math.hypot(m.tx - m.x, m.ty - m.y) > 0.5) return now;
    if (st === 'sleeping') {
      // Settled at the desk with the rest label: still until woken. Anything else is about to change.
      const settled =
        Math.hypot(m.tx - p.desk.x, m.ty - p.desk.y) <= 2 && m.intent.kind === 'rest' && m.intent.label === '쉬는 중';
      if (!settled) return now;
      continue;
    }
    if (ANIMATED_PARKED.has(m.intent.kind) || now >= m.waitUntil) return now;
    wake = Math.min(wake, m.waitUntil);
  }
  return wake;
}

/**
 * Sends `from` over to stand beside `toPersona`'s desk carrying the hand-off.
 * Returns `prev` itself when `from` isn't in the office or can't get there.
 */
export function sendOnHandoff(prev: Record<string, Mover>, from: string, toPersona: Persona): Record<string, Mover> {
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
}
