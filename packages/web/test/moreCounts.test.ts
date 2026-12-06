import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import type { Task } from '@aiteam/shared';
import { flush, json, makeTask, stubFetch } from './helpers';

const { ensureMoreCounts, invalidateMoreCounts, resetMoreCountsForTests, useMoreCountsStore } = await import(
  '../src/components/term/moreCountsStore'
);
const { forecastKey } = await import('../src/components/term/useForecast');

const counts = () => useMoreCountsStore.getState().counts;

describe('더 보기 숫자 — 한 번 읽어 같이 쓴다 (M60)', () => {
  beforeEach(() => resetMoreCountsForTests());

  test('두 곳이 같은 때에 물어도 요청은 하나, 숫자는 /api/counts 하나로', async () => {
    const calls = stubFetch((url) => (url === '/api/counts' ? json({ backlog: 3, lessons: 5, study: 7 }) : undefined));
    ensureMoreCounts('k1');
    ensureMoreCounts('k1');
    await flush();
    ensureMoreCounts('k1');
    assert.deepEqual(calls.map((c) => c.url), ['/api/counts']);
    assert.deepEqual(counts(), { backlog: 3, lessons: 5, study: 7 });
  });

  test('읽는 사이에 무언가 바뀌면 끝난 뒤 한 번 더 — 여러 번 바뀌어도 한 번', async () => {
    let n = 0;
    const answers: Array<() => void> = [];
    const calls = stubFetch((url) => {
      if (url !== '/api/counts') return undefined;
      n += 1;
      const body = { backlog: n, lessons: 0, study: 0 };
      return new Promise<Response>((r) => answers.push(() => r(json(body))));
    });
    ensureMoreCounts('a');
    ensureMoreCounts('b');
    ensureMoreCounts('c');
    assert.equal(calls.length, 1);
    answers.shift()!();
    await flush();
    assert.equal(calls.length, 2, '마지막 것만 한 번 더');
    answers.shift()!();
    await flush();
    assert.equal(counts().backlog, 2);
    ensureMoreCounts('c');
    assert.equal(calls.length, 2);
  });

  test('주인이 목록을 손으로 바꾸면 같은 열쇠라도 다시 읽는다 — 읽는 중이었으면 끝나고 한 번 더', async () => {
    let backlog = 4;
    const answers: Array<() => void> = [];
    const calls = stubFetch((url) => {
      if (url !== '/api/counts') return undefined;
      const body = { backlog, lessons: 1, study: 1 };
      return new Promise<Response>((r) => answers.push(() => r(json(body))));
    });
    ensureMoreCounts('k');
    backlog = 3;
    invalidateMoreCounts();
    answers.shift()!();
    await flush();
    assert.equal(calls.length, 2, '보낸 뒤에 바뀐 것은 다음 요청이 읽는다');
    answers.shift()!();
    await flush();
    assert.equal(counts().backlog, 3);
    backlog = 2;
    invalidateMoreCounts();
    answers.shift()!();
    await flush();
    assert.equal(counts().backlog, 2);
    assert.equal(calls.length, 3);
  });

  test('요청이 실패하면 숫자 없이(0이 아니라) — 같은 열쇠로 되풀이하지 않는다', async () => {
    const calls = stubFetch(() => json({}, 500));
    ensureMoreCounts('x');
    await flush();
    assert.deepEqual(counts(), { backlog: null, lessons: null, study: null });
    ensureMoreCounts('x');
    assert.equal(calls.length, 1);
  });
});

describe('끝나는 시각 — 계산 재료가 바뀔 때만 다시 묻는다 (M60)', () => {
  const quota = { sleeping: false, sleepUntil: null };
  const key = (tasks: Task[], q: Parameters<typeof forecastKey>[0]['quota'] = quota, resyncTick = 0) =>
    forecastKey({ tasks, quota: q, resyncTick });

  test('끝난 작업의 제목이나 순서가 바뀌는 것으로는 그대로', () => {
    const open = makeTask({ id: 'o', status: 'running' });
    const done = makeTask({ id: 'd', status: 'completed' });
    const before = key([open, done]);
    assert.equal(key([open, { ...done, title: '새 이름', position: 99 }]), before);
    assert.equal(key([open, done, makeTask({ id: 'f', status: 'failed' })]), before, '실패는 남은 일도 걸린 시간도 아니다');
  });

  test('남은 일이 늘거나 줄거나 바뀌면, 하나가 끝나면, 쉬기 시작하면, 다시 연결되면 달라진다', () => {
    const open = makeTask({ id: 'o', status: 'pending' });
    const before = key([open]);
    assert.notEqual(key([{ ...open, status: 'running' }]), before);
    assert.notEqual(key([open, makeTask({ id: 'n', status: 'pending' })]), before);
    assert.notEqual(key([{ ...open, status: 'completed' }]), before);
    assert.notEqual(key([open], { sleeping: true, sleepUntil: '2026-12-07T09:00:00.000Z' }), before);
    assert.notEqual(key([open], { ...quota, codex: { sleeping: true, sleepUntil: 'x' } }), before);
    assert.notEqual(key([open], quota, 1), before);
  });
});
