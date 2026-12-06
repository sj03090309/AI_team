import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OwnerQuestion, SteerNote, WsEvent } from '@aiteam/shared';

/**
 * M59 through the real pipeline with the fake engine (no tokens): a note sent
 * while a Claude stage works goes into that stage, not the next one; Codex
 * keeps the old next-stage behaviour; a stage's question can be answered from
 * the dashboard, runs out into an assumption, or is withdrawn by a cancel.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-live-pipe-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_DESKTOP_NOTIFICATIONS = '0';
process.env.AITEAM_PHONE_NOTIFY = '0';
const promptLog = join(dir, 'prompts.log');
process.env.AITEAM_TEST_PROMPT_LOG = promptLog;

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { resolvePreset } = await import('../src/presets/index.js');
const { listSteerNotes } = await import('../src/db/steer.js');
const { listQuestionsByRun } = await import('../src/db/questions.js');
const { listArtifactsByRun } = await import('../src/db/artifacts.js');
const { cancelRun } = await import('../src/engine/cancellation.js');

const app = Fastify();
registerHttpRoutes(app);
await app.ready();

const preset = resolvePreset('build-fix')!; // pm -> devops -> techlead

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-live-pipe-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

afterEach(() => {
  delete process.env.AITEAM_TEST_STAGE_DELAY_MS;
  delete process.env.AITEAM_TEST_ASK_STAGE;
  delete process.env.AITEAM_ASK_WAIT_SEC;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs the pipeline; `during` is called once, a moment after the first stage started. */
async function runWith(engine: 'claude' | 'codex', during: (runId: string) => Promise<unknown>) {
  const run = createRun({ task: '실행 중 끼어들기', preset, tokenBudget: 200_000 });
  const events: WsEvent[] = [];
  let side: Promise<unknown> | undefined;
  const result = await runPipeline({
    runId: run.id,
    task: '실행 중 끼어들기',
    preset,
    workspacePath: initWorkspace(),
    engine,
    onEvent: (e) => {
      events.push(e);
      if (e.type === 'stage-started' && !side) side = sleep(100).then(() => during(run.id));
    },
  });
  return { run, events, result, side: await side };
}

const steerNow = (runId: string, text: string) =>
  app.inject({ method: 'POST', url: `/api/runs/${runId}/steer`, payload: { text } });

test('Claude: 일하는 중에 보낸 메모는 지금 단계가 바로 받는다 (전달됨)', async () => {
  process.env.AITEAM_TEST_STAGE_DELAY_MS = '400';
  const { run, events, result, side } = await runWith('claude', (id) => steerNow(id, '표 대신 목록으로 해 주세요'));
  assert.equal(result.status, 'completed');

  const res = side as Awaited<ReturnType<typeof steerNow>>;
  assert.equal(res.statusCode, 201);
  const note = res.json() as SteerNote;
  assert.equal(note.consumedStage, 'pm', '보낸 순간 일하던 단계');
  assert.equal(note.consumedLive, true);
  assert.ok(note.consumedAt);

  const consumed = events.filter((e) => e.type === 'steer-consumed');
  assert.deepEqual(consumed, [{ type: 'steer-consumed', runId: run.id, noteId: note.id, stage: 'pm', live: true }]);
  assert.equal(listSteerNotes(run.id)[0].consumedLive, true);
  assert.match(readFileSync(promptLog, 'utf-8'), /=== pm \(live\)\n표 대신 목록으로 해 주세요/);
  // The stage's report says it got the note.
  const plan = listArtifactsByRun(run.id).find((a) => a.type === 'plan');
  assert.match(JSON.stringify(plan?.payload), /\[live\] 표 대신 목록으로 해 주세요/);
});

test('Codex: 실행 중 메모는 예전처럼 다음 단계가 받는다', async () => {
  process.env.AITEAM_TEST_STAGE_DELAY_MS = '400';
  const { run, events, result, side } = await runWith('codex', (id) => steerNow(id, '다음 단계에서 반영해 주세요'));
  assert.equal(result.status, 'completed');
  const res = side as Awaited<ReturnType<typeof steerNow>>;
  assert.equal(res.statusCode, 201);
  assert.equal((res.json() as SteerNote).consumedAt, null, '보낸 순간에는 아직 기다린다');

  const [stored] = listSteerNotes(run.id);
  assert.equal(stored.consumedStage, 'devops');
  assert.equal(stored.consumedLive, false);
  const consumed = events.filter((e) => e.type === 'steer-consumed') as Array<{ live?: boolean; stage: string }>;
  assert.deepEqual(consumed.map((c) => [c.stage, c.live]), [['devops', undefined]]);
});

test('질문 카드: 단계가 물으면 대시보드에서 답하고, 그 단계 보고에 답이 남는다', async () => {
  process.env.AITEAM_TEST_ASK_STAGE = 'pm';
  const run = createRun({ task: '질문 시험', preset, tokenBudget: 200_000 });
  const events: WsEvent[] = [];
  let answered: Promise<{ statusCode: number }> | undefined;
  const result = await runPipeline({
    runId: run.id,
    task: '질문 시험',
    preset,
    workspacePath: initWorkspace(),
    engine: 'claude',
    onEvent: (e) => {
      events.push(e);
      if (e.type === 'question-asked') {
        answered = app.inject({ method: 'POST', url: `/api/questions/${e.question.id}/answer`, payload: { answer: '이름순' } });
      }
    },
  });
  assert.equal(result.status, 'completed');
  assert.equal((await answered!).statusCode, 200);

  const [q] = listQuestionsByRun(run.id);
  assert.equal(q.stage, 'pm');
  assert.equal(q.role, 'pm');
  assert.deepEqual(q.options, ['최신순', '이름순']);
  assert.equal(q.status, 'answered');
  assert.equal(q.answer, '이름순');
  assert.deepEqual(
    events.filter((e) => e.type === 'question-asked' || e.type === 'question-resolved').map((e) => e.type),
    ['question-asked', 'question-resolved'],
  );
  const plan = listArtifactsByRun(run.id).find((a) => a.type === 'plan');
  assert.match(JSON.stringify(plan?.payload), /\[ask\] 답: 이름순/);
});

test('질문 카드: 답이 없으면 기본값으로 진행하고 보고에 [가정]으로 남는다', async () => {
  process.env.AITEAM_TEST_ASK_STAGE = 'devops';
  process.env.AITEAM_ASK_WAIT_SEC = '0.2';
  const { run, result } = await runWith('claude', async () => undefined);
  assert.equal(result.status, 'completed');
  const [q] = listQuestionsByRun(run.id);
  assert.equal(q.status, 'assumed');
  assert.equal(q.answer, '최신순');
  const diff = listArtifactsByRun(run.id).find((a) => a.type === 'diff');
  assert.match(JSON.stringify(diff?.payload), /- \[가정\] \[fake\] 목록은 최신순과 이름순 중 어느 쪽으로 정렬할까요\? → 최신순/);
});

test('질문 카드: 기다리는 중에 멈추면 질문을 거두고 작업은 취소된다', async () => {
  process.env.AITEAM_TEST_ASK_STAGE = 'pm';
  const run = createRun({ task: '멈춤 시험', preset, tokenBudget: 200_000 });
  const result = await runPipeline({
    runId: run.id,
    task: '멈춤 시험',
    preset,
    workspacePath: initWorkspace(),
    engine: 'claude',
    onEvent: (e) => {
      if (e.type === 'question-asked') setTimeout(() => cancelRun(run.id), 20);
    },
  });
  assert.equal(result.status, 'cancelled');
  const [q] = listQuestionsByRun(run.id) as OwnerQuestion[];
  assert.equal(q.status, 'cancelled');
  const late = await app.inject({ method: 'POST', url: `/api/questions/${q.id}/answer`, payload: { answer: '이름순' } });
  assert.equal(late.statusCode, 409);
});

test('Codex 단계는 질문하지 않는다', async () => {
  process.env.AITEAM_TEST_ASK_STAGE = 'pm';
  const { run, result } = await runWith('codex', async () => undefined);
  assert.equal(result.status, 'completed');
  assert.equal(listQuestionsByRun(run.id).length, 0);
});
