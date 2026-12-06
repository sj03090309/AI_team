import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ROSTER } from '../src/agents';
import {
  advanceMovers,
  COFFEE,
  freshMovers,
  officeWakeAt,
  type AgentUiState,
  type Mover,
} from '../src/components/office/officeSim';
import { withRandom } from './helpers';

const NOW = 1_000_000;
const idle = (): AgentUiState => 'idle';

/** Everyone seated at their desk, doing nothing that animates, until `NOW + 60s + i`. */
function seated(): Record<string, Mover> {
  const movers = withRandom([0.5], () => freshMovers());
  ROSTER.forEach((p, i) => {
    movers[p.name] = { ...movers[p.name], waitUntil: NOW + 60_000 + i * 1_000, intent: { kind: 'idle', label: '자리에서 쉬는 중' } };
  });
  return movers;
}

describe('사무실 타이머 — 모두 가만히 있으면 쉰다 (M60)', () => {
  test('모두 앉아 쉬는 중이면 가장 먼저 일어날 사람의 시각까지 멈춘다', () => {
    const movers = seated();
    assert.equal(officeWakeAt(movers, NOW, idle), NOW + 60_000);
    // Until then a tick changes nothing — that is what makes stopping safe.
    for (const t of [NOW, NOW + 30_000, NOW + 59_999]) {
      assert.equal(advanceMovers(movers, t, idle), movers, `t=${t}`);
    }
    // At that time someone stirs, and the timer runs again.
    assert.equal(officeWakeAt(movers, NOW + 60_000, idle), NOW + 60_000);
    assert.notEqual(withRandom([0.9], () => advanceMovers(movers, NOW + 60_000, idle)), movers);
  });

  test('누가 걷거나, 일하거나, 자리에서 커피를 홀짝이면 지금 틱이 필요하다', () => {
    const walking = seated();
    walking.backend = { ...walking.backend, tx: COFFEE.x, ty: COFFEE.y };
    assert.equal(officeWakeAt(walking, NOW, idle), NOW);

    const working = seated();
    assert.equal(officeWakeAt(working, NOW, (n) => (n === 'pm' ? 'working' : 'idle')), NOW);

    const sipping = seated();
    sipping.qa = { ...sipping.qa, intent: { kind: 'sip', label: '커피 홀짝이는 중' } };
    assert.equal(officeWakeAt(sipping, NOW, idle), NOW);

    const pausing = seated();
    pausing.frontend = { ...pausing.frontend, pauseTicks: 2 };
    assert.equal(officeWakeAt(pausing, NOW, idle), NOW);
  });

  test('모두 쉬는 중(사용 한도)이고 자리에 앉았으면 무언가 바뀔 때까지 멈춘다', () => {
    const asleep = seated();
    for (const p of ROSTER) asleep[p.name] = { ...asleep[p.name], intent: { kind: 'rest', label: '쉬는 중' } };
    const sleeping = (): AgentUiState => 'sleeping';
    assert.equal(officeWakeAt(asleep, NOW, sleeping), Infinity);
    assert.equal(advanceMovers(asleep, NOW + 3_600_000, sleeping), asleep);
    // Just fallen asleep, label not yet switched: one more tick to settle.
    assert.equal(officeWakeAt(seated(), NOW, sleeping), NOW);
  });

  test('무작위 장면에서도: 멈추라고 한 동안은 틱이 아무것도 바꾸지 않는다', () => {
    let seed = 7;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    withRandom(rand, () => {
      let movers = seated();
      // The team's state shifts every 1,000 steps: idle, one at work, all asleep, a failure.
      let phase = 0;
      const stateOf = (name: string): AgentUiState =>
        phase === 0 ? 'idle' : phase === 1 ? (name === 'pm' ? 'working' : 'done') : phase === 2 ? 'sleeping' : 'failed';
      let now = NOW;
      let quietChecks = 0;
      for (let step = 0; step < 8_000; step++) {
        phase = Math.floor(step / 1_000) % 4;
        const wake = officeWakeAt(movers, now, stateOf);
        if (wake > now) {
          const probe = Math.min(wake - 1, now + 5_000);
          assert.equal(advanceMovers(movers, probe, stateOf), movers, `step ${step}: quiet until ${wake}, changed at ${probe}`);
          quietChecks += 1;
          now = Number.isFinite(wake) ? wake : now + 130;
        } else {
          movers = advanceMovers(movers, now, stateOf);
          now += 130;
        }
      }
      assert.ok(quietChecks > 20, `the walk reached quiet stretches (${quietChecks})`);
    });
  });
});
