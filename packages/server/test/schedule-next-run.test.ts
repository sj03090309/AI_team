// A zone with daylight saving, so the DST cases below mean something.
// node:test runs each file in its own process — this doesn't leak.
process.env.TZ = 'America/New_York';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeNextRunAt } from '@aiteam/shared';

/** Local-time constructor, same as the function under test uses. */
const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi);
const parts = (d: Date | null) =>
  d && [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()];

test('매일: 오늘 시각이 아직 안 지났으면 오늘, 지났으면 내일', () => {
  assert.deepEqual(parts(computeNextRunAt({ repeat: 'daily', timeOfDay: '23:00' }, local(2026, 6, 10, 20, 0))), [2026, 6, 10, 23, 0]);
  assert.deepEqual(parts(computeNextRunAt({ repeat: 'daily', timeOfDay: '02:00' }, local(2026, 6, 10, 20, 0))), [2026, 6, 11, 2, 0]);
});

test('정각에 막 돈 직후에는 같은 시각을 다시 고르지 않는다 (엄격히 이후)', () => {
  const at = local(2026, 6, 10, 2, 0);
  assert.deepEqual(parts(computeNextRunAt({ repeat: 'daily', timeOfDay: '02:00' }, at)), [2026, 6, 11, 2, 0]);
});

test('한 번: 다음에 오는 그 시각 (오늘 또는 내일)', () => {
  assert.deepEqual(parts(computeNextRunAt({ repeat: 'once', timeOfDay: '23:00' }, local(2026, 6, 10, 9, 0))), [2026, 6, 10, 23, 0]);
  assert.deepEqual(parts(computeNextRunAt({ repeat: 'once', timeOfDay: '08:00' }, local(2026, 6, 10, 9, 0))), [2026, 6, 11, 8, 0]);
});

test('매주: 다음 해당 요일, 그날 시각이 지났으면 일주일 뒤', () => {
  // 2026-06-10 is a Wednesday.
  const wed = local(2026, 6, 10, 12, 0);
  assert.equal(wed.getDay(), 3);
  assert.deepEqual(parts(computeNextRunAt({ repeat: 'weekly', timeOfDay: '09:00', weekday: 1 }, wed)), [2026, 6, 15, 9, 0]);
  assert.deepEqual(parts(computeNextRunAt({ repeat: 'weekly', timeOfDay: '13:00', weekday: 3 }, wed)), [2026, 6, 10, 13, 0]);
  assert.deepEqual(parts(computeNextRunAt({ repeat: 'weekly', timeOfDay: '11:00', weekday: 3 }, wed)), [2026, 6, 17, 11, 0]);
});

test('맞을 수 없는 규칙은 null', () => {
  assert.equal(computeNextRunAt({ repeat: 'weekly', timeOfDay: '09:00', weekday: null }, new Date()), null);
  assert.equal(computeNextRunAt({ repeat: 'daily', timeOfDay: '24:00' }, new Date()), null);
  assert.equal(computeNextRunAt({ repeat: 'daily', timeOfDay: '9:00' }, new Date()), null);
});

test('서머타임 시작일: 없는 시각(02:30)은 그날 밀린 시각(03:30)에 한 번 돌고, 다음은 다음 날 02:30', () => {
  // US clocks jump 02:00 → 03:00 on 2026-03-08.
  const first = computeNextRunAt({ repeat: 'daily', timeOfDay: '02:30' }, local(2026, 3, 7, 12, 0));
  assert.deepEqual(parts(first), [2026, 3, 8, 3, 30]);
  const second = computeNextRunAt({ repeat: 'daily', timeOfDay: '02:30' }, first!);
  assert.deepEqual(parts(second), [2026, 3, 9, 2, 30]);
});

test('서머타임 끝나는 날: 두 번 오는 01:30에 한 번만 돈다', () => {
  // US clocks fall back 02:00 → 01:00 on 2026-11-01, so 01:30 happens twice.
  const first = computeNextRunAt({ repeat: 'daily', timeOfDay: '01:30' }, local(2026, 10, 31, 12, 0));
  assert.deepEqual(parts(first), [2026, 11, 1, 1, 30]);
  assert.equal(first!.toISOString(), '2026-11-01T05:30:00.000Z', '첫 번째 01:30 (EDT)');
  const second = computeNextRunAt({ repeat: 'daily', timeOfDay: '01:30' }, first!);
  assert.deepEqual(parts(second), [2026, 11, 2, 1, 30], '두 번째 01:30이 아니라 다음 날');
});
