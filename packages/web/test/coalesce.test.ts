import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { coalesce, type CoalesceClock } from '../src/store/coalesce';
import { flush } from './helpers';

/** A clock the test moves by hand; timers fire only when `advance` passes them. */
function fakeClock() {
  let now = 1_000;
  let timers: Array<{ at: number; fn: () => void; id: number }> = [];
  let nextId = 1;
  const clock: CoalesceClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.push({ at: now + ms, fn, id });
      return id;
    },
    clearTimeout: (handle) => {
      timers = timers.filter((t) => t.id !== handle);
    },
  };
  return {
    clock,
    pending: () => timers.length,
    advance(ms: number) {
      now += ms;
      const due = timers.filter((t) => t.at <= now);
      timers = timers.filter((t) => t.at > now);
      for (const t of due) t.fn();
    },
  };
}

/** A fetch the test answers by hand. */
function manualRun() {
  const open: Array<() => void> = [];
  let started = 0;
  const seen: boolean[] = [];
  const run = (superseded: () => boolean) => {
    started += 1;
    return new Promise<void>((resolve) => {
      open.push(() => {
        seen.push(superseded());
        resolve();
      });
    });
  };
  return {
    run,
    started: () => started,
    seen,
    async answer() {
      open.shift()!();
      await flush();
    },
  };
}

describe('coalesce: one refetch per burst (M60)', () => {
  test('the first request goes out at once', () => {
    const c = fakeClock();
    const r = manualRun();
    coalesce(r.run, () => 500, c.clock).request();
    assert.equal(r.started(), 1);
  });

  test('a burst during a request becomes exactly one follow-up, told it was overtaken', async () => {
    const c = fakeClock();
    const r = manualRun();
    const q = coalesce(r.run, () => 500, c.clock);
    for (let i = 0; i < 10; i++) q.request();
    assert.equal(r.started(), 1);
    c.advance(100);
    await r.answer();
    assert.deepEqual(r.seen, [true], 'the first answer is known to be behind');
    // 100ms after the first started: the follow-up waits out the rest of the gap.
    assert.equal(r.started(), 1);
    c.advance(399);
    assert.equal(r.started(), 1);
    c.advance(1);
    assert.equal(r.started(), 2);
    await r.answer();
    assert.deepEqual(r.seen, [true, false]);
    assert.equal(c.pending(), 0);
  });

  test('requests inside the gap after a finished fetch share one more fetch; a late one gets its own', async () => {
    const c = fakeClock();
    const r = manualRun();
    const q = coalesce(r.run, () => 500, c.clock);
    q.request();
    await r.answer();
    c.advance(50);
    q.request();
    q.request();
    assert.equal(r.started(), 1);
    c.advance(450);
    assert.equal(r.started(), 2);
    await r.answer();
    c.advance(10_000);
    q.request();
    assert.equal(r.started(), 3, 'quiet for a while: straight out again');
    await r.answer();
  });

  test('a request after the last answer is never dropped, even with no gap', async () => {
    const c = fakeClock();
    const r = manualRun();
    const q = coalesce(r.run, () => 0, c.clock);
    q.request();
    q.request();
    await r.answer();
    assert.equal(r.started(), 2);
    await r.answer();
    q.request();
    assert.equal(r.started(), 3);
    await r.answer();
  });

  test('a fetch that throws or rejects still lets the next one through', async () => {
    const c = fakeClock();
    let calls = 0;
    const q = coalesce(
      () => {
        calls += 1;
        if (calls === 1) throw new Error('boom');
        return Promise.reject(new Error('down'));
      },
      () => 0,
      c.clock,
    );
    q.request();
    q.request();
    await flush();
    q.request();
    await flush();
    assert.equal(calls, 3);
  });

  test('cancel drops a waiting follow-up', async () => {
    const c = fakeClock();
    const r = manualRun();
    const q = coalesce(r.run, () => 500, c.clock);
    q.request();
    await r.answer();
    q.request();
    assert.equal(c.pending(), 1);
    q.cancel();
    c.advance(1_000);
    assert.equal(r.started(), 1);
  });
});
