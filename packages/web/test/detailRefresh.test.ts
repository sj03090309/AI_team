import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import type { WsEvent } from '@aiteam/shared';
import { installStorage, json, stubFetch } from './helpers';

installStorage('sessionStorage');
const { bumpConcerns, useJourneyStore } = await import('../src/store/journeyStore');
const { cancelPendingRefetches, setRefetchGapMs, useRunStore } = await import('../src/store/runStore');
const { RECENT_NEWS_MS, skipSafetyPoll } = await import('../src/components/shell/detail/useDetailRefresh');

const journey = () => useJourneyStore.getState();
const apply = (e: WsEvent) => useRunStore.getState().applyEvent(e);

describe('열린 작업은 자기 소식에만 다시 읽는다 (M60)', () => {
  beforeEach(() => {
    cancelPendingRefetches();
    setRefetchGapMs(0);
    stubFetch((url) => (url === '/api/tasks' ? json({ tasks: [], blockedTaskIds: [], runs: {} }) : json({})));
  });

  test('범위 없는 새로 읽기(다시 연결·잠듦)는 모두에게, 범위 있는 것은 그 작업·실행에만', () => {
    assert.equal(bumpConcerns(null, 't1', 'r1'), true);
    assert.equal(bumpConcerns({ taskId: 't1' }, 't1', null), true);
    assert.equal(bumpConcerns({ runId: 'r1' }, 't1', 'r1'), true);
    assert.equal(bumpConcerns({ taskId: 't2', runId: 'r2' }, 't1', 'r1'), false);
    assert.equal(bumpConcerns({ runId: 'r2' }, 't1', null), false, '아직 실행이 없는 작업은 실행 소식과 무관');
    assert.equal(bumpConcerns({ runId: null, taskId: null }, 't1', null), false);
  });

  test('소켓 소식마다 어느 작업·실행 것인지 적어 둔다', () => {
    apply({ type: 'stage-started', runId: 'r1', stage: 'pm', agent: 'pm', status: 'running', startedAt: '' } as WsEvent);
    assert.deepEqual(journey().lastBump, { runId: 'r1' });
    apply({ type: 'task-started', taskId: 't9', runId: 'r9', startedAt: '' } as WsEvent);
    assert.deepEqual(journey().lastBump, { taskId: 't9', runId: 'r9' });
    apply({ type: 'task-queued', taskId: 't8', title: '', status: 'pending', createdAt: '' } as WsEvent);
    assert.deepEqual(journey().lastBump, { taskId: 't8', runId: null });
    apply({
      type: 'question-asked',
      question: { id: 'q', runId: 'r3', stage: 'pm', question: '?', options: [], status: 'open' },
    } as unknown as WsEvent);
    assert.deepEqual(journey().lastBump, { runId: 'r3' });
    apply({ type: 'resumed', taskId: 't1', runId: 'r1', resumedAt: '' } as WsEvent);
    assert.equal(journey().lastBump, null, '쉬다 깨는 건 같은 폴더의 다른 작업에도 걸릴 수 있어 모두에게');
  });

  test('다시 연결되면 열린 작업이 무엇이든 다시 읽는다', async () => {
    journey().bump({ runId: 'someone-else' });
    const before = journey().refreshTick;
    await useRunStore.getState().resync();
    assert.ok(journey().refreshTick > before);
    assert.equal(journey().lastBump, null);
  });
});

describe('안전 확인(20초) — 소켓이 살아 있고 최근 소식이 있으면 쉰다 (M60)', () => {
  const now = 1_000_000;
  test('연결돼 있고 1분 안에 이 작업 소식이 왔으면 건너뛴다', () => {
    assert.equal(skipSafetyPoll(true, now - 5_000, now), true);
  });
  test('연결이 끊겼으면 소식이 있었어도 확인한다', () => {
    assert.equal(skipSafetyPoll(false, now - 5_000, now), false);
  });
  test('연결돼 있어도 오래 조용했으면 확인한다', () => {
    assert.equal(skipSafetyPoll(true, now - RECENT_NEWS_MS, now), false);
    assert.equal(skipSafetyPoll(true, 0, now), false, '소식을 한 번도 못 들었으면 확인');
  });
});
