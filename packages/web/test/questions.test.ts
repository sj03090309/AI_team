import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import type { OwnerQuestion, SteerNote, WsEvent } from '@aiteam/shared';
import type { RunBrief } from '../src/api/client';
import { steerView } from '../src/components/journey/journeyModel';
import { mineReason } from '../src/components/shell/list/rowText';
import { askerLabel, fallbackLine, remainingLabel, settledQuestions } from '../src/components/shell/detail/questionModel';
import { inputView } from '../src/components/shell/detail/taskDetailModel';
import { buildStaffView } from '../src/components/shell/side/staffModel';
import { classifyAll, groupRows } from '../src/components/taskQueue/queueGroups';
import { flush, installStorage, json, makeTask, stubFetch } from './helpers';

/*
 * M59 on the dashboard: a note that went straight into a working Claude stage
 * says so, and a teammate's question puts the task in 내 차례, on the staff
 * card, and on a card in the task — then reads back as an answer or an
 * assumption (가정) once settled.
 */

installStorage('sessionStorage');
const { useRunStore } = await import('../src/store/runStore');
const { useJourneyStore } = await import('../src/store/journeyStore');
const client = await import('../src/api/client');

const store = () => useRunStore.getState();
const initial = store();

function question(over: Partial<OwnerQuestion> = {}): OwnerQuestion {
  return {
    id: 'q1',
    runId: 'r1',
    taskId: 't-q',
    stage: 'frontend',
    role: 'frontend',
    question: '목록은 최신순과 이름순 중 어느 쪽이 좋을까요?',
    options: ['최신순', '이름순'],
    defaultAnswer: '최신순',
    why: null,
    status: 'open',
    answer: null,
    createdAt: '2026-12-06T12:00:00.000Z',
    deadlineAt: '2026-12-06T12:05:00.000Z',
    resolvedAt: null,
    ...over,
  };
}

const brief = (over: Partial<RunBrief> = {}): RunBrief => ({
  prNumber: null,
  prUrl: null,
  prMergedAt: null,
  lastPauseReason: null,
  currentStage: null,
  ...over,
});

beforeEach(() => {
  useRunStore.setState({ ...initial, askLog: [], questions: [] }, true);
  stubFetch((url) => {
    if (url === '/api/tasks') return json({ tasks: [], blockedTaskIds: [], runs: {} });
    return undefined;
  });
});

// --- notes straight into the working stage ---------------------------------------

describe('바로 전달 (M59)', () => {
  const note = (over: Partial<SteerNote> = {}): SteerNote => ({
    id: 1,
    runId: 'r1',
    text: '버튼 색은 초록으로',
    createdAt: '2026-12-06T12:00:00.000Z',
    consumedAt: null,
    consumedStage: null,
    ...over,
  });

  test('일하던 단계가 바로 받은 메모는 그렇게 말한다', () => {
    const v = steerView(note({ consumedStage: 'backend', consumedAt: 'x', consumedLive: true }));
    assert.deepEqual(v, { delivered: true, text: '일하던 서버 담당에게 바로 전달됨' });
    assert.equal(steerView(note({ consumedStage: 'backend', consumedAt: 'x', consumedLive: false })).text, '다음 단계에 전달됨 · 서버 담당');
  });

  test('입력칸 안내: Claude가 일하는 중이면 바로 전달, Codex나 쉬는 중이면 다음 단계', () => {
    assert.match(inputView({ status: 'running', runId: 'r1', engine: 'claude' }, { isLatest: true }).hint ?? '', /지금 일하는 팀원에게 바로 전달돼요/);
    assert.match(inputView({ status: 'running', runId: 'r1', engine: 'codex' }, { isLatest: true }).hint ?? '', /다음 단계가 시작될 때/);
    assert.match(inputView({ status: 'paused', runId: 'r1', engine: 'claude' }, { isLatest: true }).hint ?? '', /다음 단계가 시작될 때/);
    assert.match(inputView({ status: 'running', runId: null, engine: 'claude' }, { isLatest: true }).hint ?? '', /아직 시작 전/);
  });

  test('소켓이 바로 전달이라고 하면 지켜보는 run에만 표시한다', () => {
    useJourneyStore.getState().watchRun('r1');
    useJourneyStore.getState().markSteerConsumed({ type: 'steer-consumed', runId: 'r1', noteId: 4, stage: 'qa', live: true });
    useJourneyStore.getState().markSteerConsumed({ type: 'steer-consumed', runId: 'r1', noteId: 5, stage: 'qa' });
    useJourneyStore.getState().markSteerConsumed({ type: 'steer-consumed', runId: 'r2', noteId: 6, stage: 'qa', live: true });
    assert.deepEqual(useJourneyStore.getState().steerLive, { 4: true });
    assert.deepEqual(useJourneyStore.getState().steerConsumed, { 4: 'qa', 5: 'qa' });
    useJourneyStore.getState().watchRun('r3');
    assert.deepEqual(useJourneyStore.getState().steerLive, {}, '다른 run을 열면 비운다');
  });
});

// --- the question in 내 차례 and on the staff card --------------------------------

describe('질문 카드 — 목록과 직원 칸', () => {
  test('질문이 열린 진행 중 작업은 내 차례 맨 위로 간다', () => {
    const asking = makeTask({ id: 'a', status: 'running', runId: 'r1', updatedAt: '2026-12-01T00:00:00.000Z' });
    const failed = makeTask({ id: 'f', status: 'failed', runId: 'r2', updatedAt: '2026-12-05T00:00:00.000Z' });
    const other = makeTask({ id: 'o', status: 'running', runId: 'r3' });
    const rows = classifyAll([asking, failed, other], { runs: {}, blockedIds: new Set(), askingRunIds: new Set(['r1']) });
    const row = rows.find((r) => r.task.id === 'a')!;
    assert.equal(row.group, 'mine');
    assert.equal(row.kind, 'question');
    assert.equal(row.state, '질문 있어요');
    assert.equal(row.glyph, '?');
    assert.equal(rows.find((r) => r.task.id === 'o')!.group, 'run');
    const mine = groupRows(rows, null, false).find((g) => g.key === 'mine')!;
    assert.deepEqual(mine.rows.map((r) => r.task.id), ['a', 'f'], '시간이 정해진 질문이 먼저');
    assert.equal(mineReason('question'), '팀의 질문에 답해 주세요');

    // Without a question it is an ordinary running row.
    const plain = classifyAll([asking], { runs: {}, blockedIds: new Set() });
    assert.equal(plain[0].group, 'run');
  });

  test('직원 칸: 질문한 팀원은 "질문에 답을 기다려요"와 질문을 보여준다', () => {
    const task = makeTask({ id: 'a', status: 'running', runId: 'r1', title: '목록 화면' });
    const view = buildStaffView({
      tasks: [task],
      runBriefs: { r1: brief({ currentStage: 'frontend' }) },
      latestByRun: {},
      quota: null,
      now: Date.parse('2026-12-06T12:01:00.000Z'),
      questions: [question()],
    });
    assert.equal(view.cards.length, 1);
    const card = view.cards[0];
    assert.equal(card.state, 'waiting');
    assert.equal(card.status, '질문에 답을 기다려요');
    assert.equal(card.name, '화면 담당');
    assert.equal(card.line, '목록은 최신순과 이름순 중 어느 쪽이 좋을까요?');
    assert.equal(card.taskId, 'a');
  });
});

// --- the card's words -------------------------------------------------------------

describe('질문 카드 — 문구', () => {
  test('남은 시간과 답이 없을 때 할 일', () => {
    const deadline = '2026-12-06T12:05:00.000Z';
    assert.equal(remainingLabel(deadline, Date.parse('2026-12-06T12:00:55.000Z')), '4분 05초 남음');
    assert.equal(remainingLabel(deadline, Date.parse('2026-12-06T12:04:48.200Z')), '12초 남음');
    assert.equal(remainingLabel(deadline, Date.parse('2026-12-06T12:05:01.000Z')), '곧 기본값으로 진행해요');
    assert.equal(remainingLabel('not a date', 0), '');
    assert.match(fallbackLine(question()), /^답이 없으면 \d\d:\d\d에 「최신순」 그대로 진행해요$/);
    assert.equal(askerLabel('backend'), '서버 담당의 질문');
  });

  test('끝난 질문: 사장님 답과 가정만, 오래된 것부터', () => {
    const settled = settledQuestions([
      question({ id: 'a', status: 'answered', answer: '이름순' }),
      question({ id: 'b', status: 'assumed', answer: '최신순', role: 'backend' }),
      question({ id: 'c', status: 'cancelled' }),
      question({ id: 'd', status: 'open' }),
    ]);
    assert.deepEqual(
      settled.map((q) => [q.id, q.kind, q.answer, q.label]),
      [
        ['a', 'answered', '이름순', '사장님 답'],
        ['b', 'assumed', '최신순', '가정 · 답이 없어서 팀이 정했어요'],
      ],
    );
    assert.equal(settled[1].who, '서버 담당');
  });
});

// --- the store and the client ------------------------------------------------------

describe('질문 카드 — store와 API', () => {
  const apply = (e: WsEvent) => store().applyEvent(e);

  test('질문이 오면 목록에 넣고, 끝나면 뺀다 — 같은 질문이 두 번 와도 하나', () => {
    const before = useJourneyStore.getState().refreshTick;
    apply({ type: 'question-asked', question: question() });
    apply({ type: 'question-asked', question: question() });
    apply({ type: 'question-asked', question: question({ id: 'q2', runId: 'r2' }) });
    assert.deepEqual(store().questions.map((q) => q.id), ['q1', 'q2']);
    assert.ok(useJourneyStore.getState().refreshTick > before, '열린 작업이 기록을 다시 읽는다');
    apply({ type: 'question-resolved', question: question({ status: 'assumed', answer: '최신순' }) });
    assert.deepEqual(store().questions.map((q) => q.id), ['q2']);
    store().dropQuestion('q2');
    assert.deepEqual(store().questions, []);
  });

  test('새로고침하면 열린 질문을 다시 불러오고, 옛 서버(주소 없음)여도 화면은 뜬다', async () => {
    stubFetch((url) => {
      if (url === '/api/presets') return json({ presets: [] });
      if (url === '/api/tasks') return json({ tasks: [], blockedTaskIds: [], runs: {} });
      if (url === '/api/quota') return json({ sleeping: false, sleepUntil: null, activeRunId: null });
      if (url === '/api/questions') return json({ questions: [question()] });
      return undefined;
    });
    await store().hydrate();
    await flush();
    assert.deepEqual(store().questions.map((q) => q.id), ['q1']);

    useRunStore.setState({ questions: [] });
    stubFetch((url) => {
      if (url === '/api/presets') return json({ presets: [] });
      if (url === '/api/tasks') return json({ tasks: [], blockedTaskIds: [], runs: {} });
      if (url === '/api/quota') return json({ sleeping: false, sleepUntil: null, activeRunId: null });
      return json({ error: 'not found' }, 404);
    });
    await store().hydrate();
    await flush();
    assert.equal(store().hydrated, true);
    assert.deepEqual(store().questions, []);
  });

  test('답 보내기와 run의 질문 목록', async () => {
    const calls = stubFetch((url) => {
      if (url === '/api/questions/q1/answer') return json({ question: question({ status: 'answered', answer: '이름순' }) });
      if (url === '/api/questions/q9/answer') {
        return json({ error: '답을 기다리는 시간이 지나서 팀이 「최신순」(으)로 진행했어요' }, 409);
      }
      if (url === '/api/runs/r1/questions') return json({ questions: [question()] });
      if (url === '/api/runs/gone/questions') return json({ error: 'nope' }, 404);
      return undefined;
    });
    const { question: answered } = await client.answerQuestion('q1', '이름순');
    assert.equal(answered.status, 'answered');
    assert.deepEqual(calls[0], { url: '/api/questions/q1/answer', method: 'POST', body: { answer: '이름순' } });
    await assert.rejects(client.answerQuestion('q9', '이름순'), /팀이 「최신순」\(으\)로 진행했어요/);
    assert.equal((await client.getRunQuestions('r1')).length, 1);
    assert.deepEqual(await client.getRunQuestions('gone'), []);
  });
});
