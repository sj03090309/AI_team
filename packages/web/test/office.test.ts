import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ROSTER } from '../src/agents';
import { activityOverlay } from '../src/components/office/activityOverlay';
import {
  blockedAt,
  DESK_RECT,
  gridPath,
  H,
  isSeat,
  nearestFree,
  OBSTACLES,
  routeTo,
  segmentClear,
  W,
  WALK_TOP,
  type Pt,
} from '../src/components/office/officeGeometry';
import {
  advanceMovers,
  COFFEE,
  decide,
  freshMovers,
  loadMovers,
  restaggerMovers,
  saveMovers,
  sendOnHandoff,
  stageToState,
  STORAGE_KEY,
  type AgentUiState,
  type Mover,
} from '../src/components/office/officeSim';
import { installStorage, withRandom } from './helpers';

const persona = (name: string) => ROSTER.find((p) => p.name === name)!;
const insideDesk = (p: Pt) => OBSTACLES.some((r) => p.x >= r.x0 && p.x <= r.x1 && p.y >= r.y0 && p.y <= r.y1);

describe('office geometry', () => {
  test('every desk is solid except for its own seat', () => {
    for (const p of ROSTER) {
      assert.ok(isSeat(p.desk), `${p.name} seat`);
      assert.ok(blockedAt(p.desk.x, p.desk.y), `${p.name} desk is solid`);
      assert.ok(!isSeat({ x: p.desk.x + 10, y: p.desk.y }), 'a point beside the chair is not a seat');
    }
  });

  test('the wall and the scene edge are not walkable', () => {
    assert.ok(blockedAt(100, WALK_TOP - 4));
    assert.ok(blockedAt(0, 120));
    assert.ok(!blockedAt(COFFEE.x, COFFEE.y));
  });

  test('nearestFree leaves free points alone and pulls blocked ones onto the floor', () => {
    assert.deepEqual(nearestFree(COFFEE), COFFEE);
    const pm = persona('pm');
    const freed = nearestFree({ x: pm.desk.x + 15, y: pm.desk.y + 8 });
    assert.ok(!blockedAt(freed.x, freed.y));
  });

  test('a straight line across a desk is not clear, one along the aisle is', () => {
    const backend = persona('backend');
    assert.ok(!segmentClear({ x: backend.desk.x - 40, y: backend.desk.y + 8 }, { x: backend.desk.x + 40, y: backend.desk.y + 8 }));
    // The aisle between the back row (y=112) and the front row (y=162).
    assert.ok(segmentClear({ x: 10, y: 145 }, { x: 300, y: 145 }));
  });

  test('routes between desks never pass through someone else’s desk', () => {
    withRandom([0.5], () => {
      for (const a of ROSTER) {
        for (const b of ROSTER) {
          if (a === b) continue;
          const dest = { x: b.desk.x - (DESK_RECT.halfW + 6), y: b.desk.y };
          const legs = routeTo(a.desk, dest);
          assert.ok(legs.length > 0, `${a.name} → beside ${b.name} has a route`);
          // Every leg after leaving the start point stays off solid furniture.
          let from = legs[0];
          for (const leg of legs.slice(1)) {
            assert.ok(segmentClear(from, leg), `${a.name} → ${b.name} cuts through a desk`);
            from = leg;
          }
          const end = legs[legs.length - 1];
          assert.ok(Math.hypot(end.x - dest.x, end.y - dest.y) < 8, 'ends where it was sent');
          for (const leg of legs.slice(0, -1)) assert.ok(!insideDesk(leg), 'no waypoint inside a desk');
        }
      }
    });
  });

  test('returning to one’s own seat ends exactly on the seat', () => {
    const qa = persona('qa');
    const legs = withRandom([0.5], () => routeTo(COFFEE, qa.desk));
    assert.deepEqual(legs[legs.length - 1], qa.desk);
  });

  test('gridPath reports an empty path for the same cell', () => {
    assert.deepEqual(gridPath({ x: 200, y: 140 }, { x: 200.5, y: 140.5 }), []);
  });

  test('scene size matches the pixel grid', () => {
    assert.equal(W, 384);
    assert.equal(H, 180);
  });
});

describe('office simulation', () => {
  const idle = (): AgentUiState => 'idle';
  const NOW = 1_000_000;

  function parked(overrides: Partial<Mover> = {}): Record<string, Mover> {
    const movers = withRandom([0.5], () => freshMovers());
    for (const name of Object.keys(movers)) movers[name] = { ...movers[name], waitUntil: NOW + 60_000, ...overrides };
    return movers;
  }

  test('stage status maps onto the person’s state', () => {
    assert.equal(stageToState('running'), 'working');
    assert.equal(stageToState('done'), 'done');
    assert.equal(stageToState('failed'), 'failed');
    assert.equal(stageToState('pending'), 'idle');
    assert.equal(stageToState(undefined), 'idle');
  });

  test('a quiet office returns the same object so React can skip the render', () => {
    const prev = parked();
    assert.equal(advanceMovers(prev, NOW, idle), prev);
  });

  test('a working teammate away from the desk heads back, then sits down to work', () => {
    const prev = parked();
    const away = { ...prev.backend, x: COFFEE.x, y: COFFEE.y, tx: COFFEE.x, ty: COFFEE.y, intent: { kind: 'coffee' as const, label: '커피 한 잔' } };
    prev.backend = away;
    const stateOf = (name: string): AgentUiState => (name === 'backend' ? 'working' : 'idle');
    const next = withRandom([0.5], () => advanceMovers(prev, NOW, stateOf));
    assert.notEqual(next, prev);
    assert.deepEqual(next.backend.intent, { kind: 'work', label: '자리로 돌아가는 중' });
    const desk = persona('backend').desk;
    const finalLeg = next.backend.path.length ? next.backend.path[next.backend.path.length - 1] : { x: next.backend.tx, y: next.backend.ty };
    assert.deepEqual(finalLeg, desk);
    // Already at the desk: the label switches to 작업 중 without moving.
    const seated = parked();
    const after = advanceMovers(seated, NOW, stateOf);
    assert.deepEqual(after.backend.intent, { kind: 'work', label: '작업 중' });
    assert.equal(after.backend.x, desk.x);
  });

  test('a sleeping team rests at their desks', () => {
    const next = advanceMovers(parked(), NOW, () => 'sleeping');
    for (const p of ROSTER) assert.deepEqual(next[p.name].intent, { kind: 'rest', label: '쉬는 중' });
  });

  test('walking moves toward the target without overshooting', () => {
    const prev = parked();
    prev.pm = { ...prev.pm, x: 200, y: 140, tx: 260, ty: 140, path: [], accel: 1, intent: { kind: 'coffee', label: '' } };
    const next = withRandom([0.5], () => advanceMovers(prev, NOW, idle));
    assert.ok(next.pm.x > 200 && next.pm.x < 260);
    assert.equal(next.pm.y, 140);
    assert.equal(next.pm.dir, 1);
  });

  test('arriving starts a dwell; desk sits last longer than errands', () => {
    const prev = parked();
    // Close enough that this tick's (eased-in) step reaches the target.
    prev.pm = { ...prev.pm, x: 259.3, y: 140, tx: 260, ty: 140, path: [], accel: 1, intent: { kind: 'handoff', label: '' } };
    prev.qa = { ...prev.qa, x: 99.45, y: 140, tx: 100, ty: 140, path: [], accel: 1, intent: { kind: 'return', label: '' } };
    const next = withRandom([0.5], () => advanceMovers(prev, NOW, idle));
    assert.equal(next.pm.x, 260);
    assert.equal(next.qa.x, 100);
    assert.equal(next.pm.waitUntil, NOW + 6_000 + 0.5 * 9_000);
    // qa's restless factor is 0.65.
    assert.equal(next.qa.waitUntil, NOW + (16_000 + 0.5 * 34_000) * 0.65);
  });

  test('walking all the way to an errand ends in a dwell, not an instant turn back', () => {
    let movers = parked();
    // Stale waitUntil from before the walk — the bug left this in place.
    movers.pm = { ...movers.pm, x: 200, y: 140, tx: 240, ty: 140, path: [], accel: 1, waitUntil: NOW - 1, intent: { kind: 'coffee', label: '' } };
    let t = NOW;
    for (let i = 0; i < 400 && (movers.pm.x !== 240 || movers.pm.waitUntil < NOW); i++) {
      t += 50;
      movers = withRandom([0.5], () => advanceMovers(movers, t, idle));
    }
    assert.equal(movers.pm.x, 240);
    assert.ok(movers.pm.waitUntil > t, 'arrival should start a dwell');
    assert.equal(movers.pm.intent.kind, 'coffee');
  });

  test('decide sends people home after an errand or a hand-off', () => {
    const pm = persona('pm');
    assert.deepEqual(decide(pm, { kind: 'handoff', label: '' }).intent, { kind: 'return', label: '자리로 돌아가는 중' });
    assert.deepEqual(decide(pm, { kind: 'coffee', label: '' }).pt, pm.desk);
    // Mostly they stay seated and do something small.
    const seated = withRandom([0.1], () => decide(pm, { kind: 'work', label: '' }));
    assert.deepEqual(seated.pt, pm.desk);
    assert.equal(seated.intent.kind, 'sip');
  });

  test('re-staggering only touches overdue people', () => {
    const prev = parked();
    assert.equal(restaggerMovers(prev, NOW), prev);
    prev.qa = { ...prev.qa, waitUntil: NOW - 1 };
    const next = withRandom([0], () => restaggerMovers(prev, NOW));
    assert.notEqual(next, prev);
    assert.equal(next.qa.waitUntil, NOW + 800);
    assert.equal(next.pm, prev.pm);
  });

  test('a hand-off walks over beside the next person’s desk', () => {
    const prev = parked();
    const techlead = persona('techlead');
    const next = withRandom([0.5], () => sendOnHandoff(prev, 'backend', techlead));
    assert.deepEqual(next.backend.intent, { kind: 'handoff', label: '팀장에게 전달하러 가는 중' });
    assert.equal(next.backend.waitUntil, 0);
    assert.equal(next.backend.accel, 0);
    assert.equal(next.pm, prev.pm);
    assert.equal(sendOnHandoff(prev, 'nobody', techlead), prev);
  });

  test('activity overlays: the hand-off carries paper, other walks carry nothing', () => {
    assert.ok(activityOverlay('handoff', 0, true).length > 0);
    assert.deepEqual(activityOverlay('coffee', 0, true), []);
    assert.deepEqual(activityOverlay('window', 3, false), []);
    // Coffee alternates between lifted and resting.
    assert.notDeepEqual(activityOverlay('coffee', 0, false), activityOverlay('coffee', 10, false));
  });
});

describe('office persistence', () => {
  test('without saved state everyone starts at their desk', () => {
    installStorage('localStorage');
    const movers = loadMovers();
    for (const p of ROSTER) assert.deepEqual({ x: movers[p.name].x, y: movers[p.name].y }, p.desk);
  });

  test('a saved scene is resumed, with anyone standing inside a desk moved onto the floor', () => {
    const storage = installStorage('localStorage');
    const base = withRandom([0.5], () => freshMovers());
    const backend = persona('backend');
    const saved = {
      ...base,
      pm: { ...base.pm, x: 200, y: 140, tx: 210, ty: 140, path: [{ x: 220, y: 140 }], waitUntil: 0 },
      backend: { ...base.backend, x: backend.desk.x + 15, y: backend.desk.y + 8, path: [{ x: 1, y: 1 }] },
    };
    delete (saved as Record<string, Mover>).qa;
    storage.setItem(STORAGE_KEY, JSON.stringify({ savedAt: Date.now(), movers: saved }));

    const restored = loadMovers();
    assert.equal(restored.pm.x, 200);
    assert.deepEqual(restored.pm.path, [{ x: 220, y: 140 }]);
    assert.ok(restored.pm.waitUntil > Date.now(), 'overdue wait is re-staggered');
    assert.ok(!blockedAt(restored.backend.x, restored.backend.y), 'moved out of the desk');
    assert.deepEqual(restored.backend.path, []);
    assert.deepEqual({ x: restored.qa.x, y: restored.qa.y }, persona('qa').desk, 'missing person starts at desk');
  });

  test('stale or corrupt snapshots start fresh', () => {
    const storage = installStorage('localStorage');
    storage.setItem(STORAGE_KEY, JSON.stringify({ savedAt: Date.now() - 7 * 60 * 60_000, movers: { pm: { x: 200, y: 140 } } }));
    assert.deepEqual({ x: loadMovers().pm.x, y: loadMovers().pm.y }, persona('pm').desk);
    storage.setItem(STORAGE_KEY, '{not json');
    assert.deepEqual({ x: loadMovers().pm.x, y: loadMovers().pm.y }, persona('pm').desk);
  });

  test('saving round-trips and never throws', () => {
    const storage = installStorage('localStorage');
    const movers = freshMovers();
    saveMovers(movers);
    const parsed = JSON.parse(storage.getItem(STORAGE_KEY)!);
    assert.deepEqual(Object.keys(parsed.movers).sort(), Object.keys(movers).sort());
    storage.setItem = () => {
      throw new Error('quota');
    };
    assert.doesNotThrow(() => saveMovers(movers));
  });
});
