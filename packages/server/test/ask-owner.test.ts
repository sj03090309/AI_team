import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { OwnerQuestion, WsEvent } from '@aiteam/shared';

/**
 * M59 질문 카드: a Claude teammate asks the owner (ask_owner), waits a few
 * minutes, and goes on with its own default when nobody answers. Here: the
 * stored question, the events, the answer route, the cap, withdrawing, the
 * phone alert, and the stage clock that stops while it waits.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-ask-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_DESKTOP_NOTIFICATIONS = '0';
delete process.env.AITEAM_PHONE_NOTIFY;
delete process.env.AITEAM_ASK_WAIT_SEC;
delete process.env.AITEAM_ASK_OWNER;

/** ntfy, as the server would have reached it. No real network. */
const sent: Array<Record<string, any>> = [];
globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
  sent.push(JSON.parse(String(init?.body)));
  return new Response('{}', { status: 200 });
}) as typeof fetch;

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { registerLoopbackGuard } = await import('../src/http/loopback.js');
const { registerOriginGuard } = await import('../src/http/origin-guard.js');
const { createRun } = await import('../src/orchestrator/pipeline.js');
const { resolvePreset } = await import('../src/presets/index.js');
const { insertQuestion, getQuestion, listQuestionsByRun } = await import('../src/db/questions.js');
const { getDb } = await import('../src/db/index.js');
const { getPhoneNotifySettings, savePhoneNotifySettings } = await import('../src/db/phone-notify.js');
const { DEFAULT_PHONE_NOTIFY_SETTINGS, PHONE_NOTIFY_EVENTS } = await import('@aiteam/shared');
const ask = await import('../src/engine/ask-owner.js');
const { startStageTimer } = await import('../src/engine/stage-timer.js');

const app = Fastify();
registerLoopbackGuard(app);
registerOriginGuard(app);
registerHttpRoutes(app);
await app.ready();

const preset = resolvePreset('build-fix')!;
const newRun = () => createRun({ task: '질문 시험', preset, tokenBudget: 200_000 });
const answer = (id: string, payload: unknown) =>
  app.inject({ method: 'POST', url: `/api/questions/${id}/answer`, payload: payload as object });

function session(runId: string, over: Partial<Parameters<typeof ask.createAskSession>[0]> = {}) {
  const events: WsEvent[] = [];
  const waits: string[] = [];
  const s = ask.createAskSession({
    runId,
    stage: 'frontend',
    role: 'frontend',
    emit: (e) => events.push(e),
    onWaitStart: () => waits.push('start'),
    onWaitEnd: () => waits.push('end'),
    waitMs: 30_000,
    ...over,
  });
  return { s, events, waits };
}

async function until(cond: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(10);
  }
  assert.fail(`시간 안에 안 됨: ${what}`);
}

beforeEach(() => {
  sent.length = 0;
});

// --- asking and answering --------------------------------------------------------

test('질문을 올리면 저장·방송되고, 사장님이 답하면 그 답으로 이어간다', async () => {
  const run = newRun();
  const { s, events, waits } = session(run.id);
  const pending = s.ask({
    question: '  목록은 최신순과 이름순 중 어느 쪽이 좋을까요?  ',
    options: ['최신순', '이름순', '최신순', '  '],
    defaultAnswer: '최신순',
    why: '첫 화면에 무엇이 먼저 보일지가 달라져요',
  });

  const [asked] = events as Array<Extract<WsEvent, { type: 'question-asked' }>>;
  assert.equal(asked.type, 'question-asked');
  const q = asked.question;
  assert.equal(q.question, '목록은 최신순과 이름순 중 어느 쪽이 좋을까요?');
  assert.deepEqual(q.options, ['최신순', '이름순'], '빈 것·겹치는 것은 뺀다');
  assert.equal(q.status, 'open');
  assert.equal(q.runId, run.id);
  assert.equal(q.stage, 'frontend');
  assert.equal(Date.parse(q.deadlineAt) - Date.parse(q.createdAt), 30_000);
  assert.deepEqual(waits, ['start']);

  const open = await app.inject({ method: 'GET', url: '/api/questions' });
  assert.deepEqual((open.json().questions as OwnerQuestion[]).map((x) => x.id), [q.id]);

  const res = await answer(q.id, { answer: '  이름순  ' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().question.status, 'answered');
  assert.equal(res.json().question.answer, '이름순');

  const outcome = await pending;
  assert.equal(outcome.kind, 'answered');
  assert.equal(outcome.kind === 'answered' && outcome.answer, '이름순');
  assert.deepEqual(waits, ['start', 'end']);
  assert.equal(events.at(-1)?.type, 'question-resolved');
  assert.equal(getQuestion(q.id)?.status, 'answered');
  assert.ok(getQuestion(q.id)?.resolvedAt);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/questions' })).json(), { questions: [] });

  const again = await answer(q.id, { answer: '최신순' });
  assert.equal(again.statusCode, 409);
  assert.match(again.json().error, /이미 답한 질문/);
  assert.equal(getQuestion(q.id)?.answer, '이름순', '두 번째 답은 무시한다');
});

test('정한 시간 안에 답이 없으면 기본값으로 진행하고 가정으로 남는다 — 늦은 답은 409', async () => {
  const run = newRun();
  const { s, events } = session(run.id, { waitMs: 60 });
  const outcome = await s.ask({ question: '버튼 문구를 바꿀까요?', defaultAnswer: '그대로 둬요' });
  assert.equal(outcome.kind, 'assumed');
  assert.equal(outcome.kind === 'assumed' && outcome.answer, '그대로 둬요');
  const [stored] = listQuestionsByRun(run.id);
  assert.equal(stored.status, 'assumed');
  assert.equal(stored.answer, '그대로 둬요');
  assert.equal((events.at(-1) as { question: OwnerQuestion }).question.status, 'assumed');

  const late = await answer(stored.id, { answer: '바꿔요' });
  assert.equal(late.statusCode, 409);
  assert.match(late.json().error, /팀이 「그대로 둬요」\(으\)로 진행했어요/);

  const list = await app.inject({ method: 'GET', url: `/api/runs/${run.id}/questions` });
  assert.equal(list.statusCode, 200);
  assert.deepEqual((list.json().questions as OwnerQuestion[]).map((x) => x.status), ['assumed']);
  assert.equal((await app.inject({ method: 'GET', url: '/api/runs/no-such-run/questions' })).statusCode, 404);
});

test('답 검사: 1~1000자, 없는 질문은 404', async () => {
  const run = newRun();
  const { s } = session(run.id);
  const pending = s.ask({ question: '어느 쪽?', defaultAnswer: 'A' });
  const id = listQuestionsByRun(run.id)[0].id;
  for (const bad of [{ answer: '' }, { answer: '   ' }, { answer: 'a'.repeat(1001) }, { answer: 3 }, {}]) {
    const res = await answer(id, bad);
    assert.equal(res.statusCode, 400, JSON.stringify(bad).slice(0, 30));
    assert.match(res.json().error, /1자 이상 1000자 이하/);
  }
  assert.equal((await answer('no-such-question', { answer: 'A' })).statusCode, 404);
  assert.equal((await answer(id, { answer: 'a'.repeat(1000) })).statusCode, 200, '경계값 1000자');
  await pending;
});

test('다른 사이트에서 온 답은 다른 POST와 같은 가드에서 막힌다', async () => {
  const run = newRun();
  const { s } = session(run.id);
  const pending = s.ask({ question: '어느 쪽?', defaultAnswer: 'A' });
  const id = listQuestionsByRun(run.id)[0].id;
  const evil = await app.inject({
    method: 'POST',
    url: `/api/questions/${id}/answer`,
    headers: { host: 'localhost:8787', origin: 'https://evil.example' },
    payload: { answer: 'B' },
  });
  assert.equal(evil.statusCode, 403);
  assert.equal(getQuestion(id)?.status, 'open');
  s.dispose();
  assert.deepEqual(await pending, { kind: 'cancelled' });
});

test('단계당 2개까지 — 세 번째와 빈 질문은 묻지 않고 스스로 정하라고 돌려준다', async () => {
  const run = newRun();
  const { s } = session(run.id, { waitMs: 20 });
  assert.deepEqual(await s.ask({ question: '   ', defaultAnswer: 'A' }), { kind: 'refused', reason: 'invalid' });
  assert.deepEqual(await s.ask({ question: '무엇?', defaultAnswer: ' ' }), { kind: 'refused', reason: 'invalid' });
  assert.equal(listQuestionsByRun(run.id).length, 0, '빈 질문은 저장하지 않는다');
  assert.equal((await s.ask({ question: '하나', defaultAnswer: 'A' })).kind, 'assumed');
  assert.equal((await s.ask({ question: '둘', defaultAnswer: 'B' })).kind, 'assumed');
  assert.deepEqual(await s.ask({ question: '셋', defaultAnswer: 'C' }), { kind: 'refused', reason: 'limit' });
  assert.equal(s.asked, 2);
  assert.equal(listQuestionsByRun(run.id).length, 2);
});

test('단계가 끝나면(dispose) 기다리던 질문을 거두고, 그 뒤에는 묻지 않는다', async () => {
  const run = newRun();
  const { s, events, waits } = session(run.id);
  const pending = s.ask({ question: '어느 쪽?', defaultAnswer: 'A' });
  s.dispose();
  assert.deepEqual(await pending, { kind: 'cancelled' });
  assert.equal(listQuestionsByRun(run.id)[0].status, 'cancelled');
  assert.deepEqual(waits, ['start', 'end']);
  assert.equal((events.at(-1) as { question: OwnerQuestion }).question.status, 'cancelled');
  assert.deepEqual(await s.ask({ question: '또?', defaultAnswer: 'A' }), { kind: 'refused', reason: 'closed' });

  const withdrawn = await answer(listQuestionsByRun(run.id)[0].id, { answer: 'B' });
  assert.equal(withdrawn.statusCode, 409);
  assert.match(withdrawn.json().error, /팀이 이 질문을 거뒀어요/);
});

test('도구 호출이 취소(abort)되면 질문을 거둔다', async () => {
  const run = newRun();
  const { s } = session(run.id);
  const ctrl = new AbortController();
  const pending = s.ask({ question: '어느 쪽?', defaultAnswer: 'A' }, ctrl.signal);
  ctrl.abort();
  assert.deepEqual(await pending, { kind: 'cancelled' });
  assert.equal(listQuestionsByRun(run.id)[0].status, 'cancelled');
});

test('서버가 다시 켜져 아무도 기다리지 않는 열린 질문은 목록에서 닫히고, 답하면 409', async () => {
  const run = newRun();
  const now = new Date().toISOString();
  insertQuestion({
    id: 'orphan-1', runId: run.id, taskId: null, stage: 'backend', role: 'backend', question: '남은 질문',
    options: [], defaultAnswer: 'A', why: null, createdAt: now, deadlineAt: now,
  });
  insertQuestion({
    id: 'orphan-2', runId: run.id, taskId: null, stage: 'backend', role: 'backend', question: '남은 질문 2',
    options: [], defaultAnswer: 'A', why: null, createdAt: now, deadlineAt: now,
  });
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/questions' })).json(), { questions: [] });
  assert.equal(getQuestion('orphan-1')?.status, 'cancelled');

  // Answered directly (before any list call closed it): closed then, and refused.
  getDb().prepare("UPDATE owner_questions SET status = 'open', resolved_at = NULL WHERE id = 'orphan-2'").run();
  const res = await answer('orphan-2', { answer: 'B' });
  assert.equal(res.statusCode, 409);
  assert.equal(getQuestion('orphan-2')?.status, 'cancelled');
});

// --- what the teammate reads back -------------------------------------------------

test('도구 결과 문장: 답·가정·거둠·거절 각각 다음에 할 일을 말한다', () => {
  const q = { question: '정렬은?' } as OwnerQuestion;
  assert.match(ask.askResultText({ kind: 'answered', answer: '이름순', question: q }, 300_000), /The owner answered: "이름순"/);
  const assumed = ask.askResultText({ kind: 'assumed', answer: '최신순', question: q }, 300_000);
  assert.match(assumed, /within 5분/);
  assert.match(assumed, /- \[가정\] 정렬은\? → 최신순/);
  assert.match(ask.askResultText({ kind: 'cancelled' }, 1000), /withdrawn/);
  assert.match(ask.askResultText({ kind: 'refused', reason: 'limit' }, 1000), /already asked 2 questions/);
  assert.match(ask.askResultText({ kind: 'refused', reason: 'invalid' }, 1000), /empty/);
  assert.match(ask.askResultText({ kind: 'refused', reason: 'error' }, 1000), /not available/);
});

test('MCP 도구 손잡이: 받은 인자로 묻고 결과를 글로 돌려준다', async () => {
  const run = newRun();
  const { s } = session(run.id, { waitMs: 20 });
  const def = ask.askOwnerTool(s, 20);
  assert.equal(def.name, 'ask_owner');
  const out = await def.handler({ question: '색은?', options: ['파랑', '초록'], defaultAnswer: '파랑' }, {});
  assert.equal(out.content[0].type, 'text');
  assert.match((out.content[0] as { text: string }).text, /Proceed with your default: "파랑"/);
  assert.equal(ask.ASK_TOOL_ID, 'mcp__aiteam__ask_owner');
});

test('기다리는 시간: 기본 5분, AITEAM_ASK_WAIT_SEC로 조정, 최대 1시간', () => {
  assert.equal(ask.askWaitMs(), 300_000);
  process.env.AITEAM_ASK_WAIT_SEC = '90';
  assert.equal(ask.askWaitMs(), 90_000);
  process.env.AITEAM_ASK_WAIT_SEC = '99999';
  assert.equal(ask.askWaitMs(), 3_600_000);
  for (const junk of ['0', '-5', 'abc']) {
    process.env.AITEAM_ASK_WAIT_SEC = junk;
    assert.equal(ask.askWaitMs(), 300_000, junk);
  }
  delete process.env.AITEAM_ASK_WAIT_SEC;
  assert.equal(ask.waitLabel(300_000), '5분');
  assert.equal(ask.waitLabel(30_000), '30초');
  assert.equal(ask.askOwnerEnabled(), true);
});

test('긴 질문·선택지는 잘라서 저장한다 (선택지는 4개까지)', () => {
  const clean = ask.cleanAskRequest({
    question: 'q'.repeat(700),
    options: ['a', 'b', 'c', 'd', 'e'],
    defaultAnswer: 'd'.repeat(400),
    why: '',
  })!;
  assert.equal(clean.question.length, 600);
  assert.ok(clean.question.endsWith('…'));
  assert.equal(clean.defaultAnswer.length, 300);
  assert.deepEqual(clean.options, ['a', 'b', 'c', 'd']);
  assert.equal(clean.why, null);
});

// --- the phone ----------------------------------------------------------------

test('휴대폰 알림: 질문이 오면 ntfy로 보내고, 언제 기본값으로 가는지 말한다', async () => {
  savePhoneNotifySettings({
    ...DEFAULT_PHONE_NOTIFY_SETTINGS,
    enabled: true,
    serverUrl: 'http://127.0.0.1:9/ntfy',
    topic: 'aiteam-test-topic-123',
  });
  const run = newRun();
  const { s } = session(run.id, { waitMs: 120_000 });
  const pending = s.ask({ question: '정렬은 어떻게 할까요?', defaultAnswer: '최신순' });
  await until(() => sent.length === 1, 'ntfy 요청');
  assert.match(sent[0].message, /^화면 담당의 질문: 정렬은 어떻게 할까요\?/);
  assert.match(sent[0].message, /2분 안에 답이 없으면 「최신순」 그대로 진행해요/);
  assert.deepEqual(sent[0].tags, ['question']);
  assert.equal(sent[0].priority, 4);
  s.dispose();
  await pending;

  process.env.AITEAM_PHONE_NOTIFY = '0';
  try {
    const { s: quiet } = session(run.id, { waitMs: 20 });
    await quiet.ask({ question: '조용히?', defaultAnswer: '네' });
    await sleep(30);
    assert.equal(sent.length, 1, 'AITEAM_PHONE_NOTIFY=0이면 보내지 않는다');
  } finally {
    delete process.env.AITEAM_PHONE_NOTIFY;
  }
});

test('휴대폰 알림 설정: 질문 알림이 생기기 전에 저장한 설정은 질문 알림이 켜져 있고, 끈 것은 꺼진 채로', () => {
  const base = { ...DEFAULT_PHONE_NOTIFY_SETTINGS, enabled: true, topic: 'aiteam-test-topic-123' };
  // A row as M56 saved it: no 'question', no knownEvents.
  getDb()
    .prepare('UPDATE phone_notify_settings SET json = ? WHERE id = 1')
    .run(JSON.stringify({ ...base, events: ['done', 'failed'] }));
  assert.deepEqual(getPhoneNotifySettings().events, ['done', 'failed', 'question']);

  // Saved since: the owner saw 'question' and left it off.
  savePhoneNotifySettings({ ...base, events: ['done'] });
  assert.deepEqual(getPhoneNotifySettings().events, ['done']);
  savePhoneNotifySettings({ ...base, events: [...PHONE_NOTIFY_EVENTS] });
  assert.deepEqual(getPhoneNotifySettings().events, [...PHONE_NOTIFY_EVENTS]);
});

// --- the stage clock ------------------------------------------------------------

test('단계 시계: 질문을 기다리는 동안 멈추고, 남은 시간만큼만 더 간다 (겹쳐도 마지막 답까지)', async () => {
  let fired = 0;
  let clock = 0;
  const timer = startStageTimer(100, () => (fired += 1), () => clock);
  clock = 40;
  timer.hold();
  timer.hold();
  await sleep(150);
  assert.equal(fired, 0, '기다리는 동안은 안 끝난다');
  timer.resume();
  await sleep(100);
  assert.equal(fired, 0, '하나가 아직 기다리는 중');
  clock = 1000;
  timer.resume();
  await sleep(30);
  assert.equal(fired, 0, '남은 60ms가 아직 안 지났다');
  await sleep(60);
  assert.equal(fired, 1);

  let late = 0;
  const cleared = startStageTimer(20, () => (late += 1));
  cleared.hold();
  cleared.clear();
  cleared.resume();
  await sleep(50);
  assert.equal(late, 0, 'clear 뒤에는 절대 안 울린다');
});
