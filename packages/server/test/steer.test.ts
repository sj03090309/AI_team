import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SteerNote, WsEvent } from '@aiteam/shared';

/**
 * M55 ③: the owner adds an instruction while a run is going ("끼어들기"), and
 * reads back what the agents touched ("실시간 기록"). The routes validate and
 * guard; the pipeline hands each waiting note to the next stage that starts.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-steer-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { registerOriginGuard } = await import('../src/http/origin-guard.js');
const { registerLoopbackGuard } = await import('../src/http/loopback.js');
const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { resolvePreset } = await import('../src/presets/index.js');
const { updateRunStatus } = await import('../src/db/runs.js');
const { insertSteerNote, listSteerNotes, consumeSteerNotes } = await import('../src/db/steer.js');
const { insertActivity } = await import('../src/db/activity.js');
const { applySteerNotes, renderSteerSection, STEER_HEADING } = await import('../src/engine/steer-prompt.js');

const app = Fastify();
registerLoopbackGuard(app);
registerOriginGuard(app);
registerHttpRoutes(app);
await app.ready();

const preset = resolvePreset('build-fix')!;
function newRun(status: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled' = 'running') {
  const run = createRun({ task: '끼어들기 시험', preset, tokenBudget: 200_000 });
  if (status !== 'running') updateRunStatus(run.id, status);
  return run;
}
const steer = (id: string, payload: unknown) =>
  app.inject({ method: 'POST', url: `/api/runs/${id}/steer`, payload: payload as object });

// --- POST /api/runs/:id/steer -------------------------------------------------

test('끼어들기 메모를 저장하고 201로 돌려준다 (앞뒤 공백은 지운다)', async () => {
  const run = newRun();
  const res = await steer(run.id, { text: '  로그인 화면은 건드리지 마세요  ' });
  assert.equal(res.statusCode, 201);
  const note = res.json() as SteerNote;
  assert.equal(note.text, '로그인 화면은 건드리지 마세요');
  assert.equal(note.runId, run.id);
  assert.equal(note.consumedAt, null);
  assert.equal(note.consumedStage, null);
  assert.ok(!Number.isNaN(Date.parse(note.createdAt)));

  const list = await app.inject({ method: 'GET', url: `/api/runs/${run.id}/steer` });
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.json(), { notes: [note] });
});

test('1~2000자만 받는다 — 비었거나 공백뿐이거나 2001자면 400', async () => {
  const run = newRun();
  for (const bad of [{ text: '' }, { text: '   \n\t ' }, { text: 'a'.repeat(2001) }, { text: 42 }, {}, { other: 'x' }]) {
    const res = await steer(run.id, bad);
    assert.equal(res.statusCode, 400, JSON.stringify(bad).slice(0, 40));
    assert.match(res.json().error, /1자 이상 2000자 이하/);
  }
  assert.equal((await app.inject({ method: 'POST', url: `/api/runs/${run.id}/steer` })).statusCode, 400, '본문 없음');
  assert.equal((await steer(run.id, { text: 'a'.repeat(2000) })).statusCode, 201, '경계값 2000자');
  assert.equal((await steer(run.id, { text: 'a' })).statusCode, 201, '경계값 1자');
  assert.equal(listSteerNotes(run.id).length, 2, '거절한 것은 저장하지 않는다');
});

test('없는 run은 404, 끝난 run(완료·실패·취소)은 한국어 409 — 멈춰 있는 run은 받는다', async () => {
  assert.equal((await steer('no-such-run', { text: '안녕' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/api/runs/no-such-run/steer' })).statusCode, 404);

  for (const status of ['completed', 'failed', 'cancelled'] as const) {
    const run = newRun(status);
    const res = await steer(run.id, { text: '늦었어요' });
    assert.equal(res.statusCode, 409, status);
    assert.match(res.json().error, /이미 끝난 작업/);
    assert.equal(listSteerNotes(run.id).length, 0);
  }
  const paused = newRun('paused'); // 한도로 쉬는 중 — 깨어나면 다음 단계가 받는다
  assert.equal((await steer(paused.id, { text: '이어서 할 때 반영해 주세요' })).statusCode, 201);
});

test('다른 사이트에서 온 요청은 기존 POST 라우트와 같은 가드에서 막힌다', async () => {
  const run = newRun();
  const evil = await app.inject({
    method: 'POST',
    url: `/api/runs/${run.id}/steer`,
    headers: { host: 'localhost:8787', origin: 'https://evil.example' },
    payload: { text: '몰래 지시' },
  });
  assert.equal(evil.statusCode, 403);
  const rebind = await app.inject({
    method: 'POST',
    url: `/api/runs/${run.id}/steer`,
    headers: { host: 'attacker.example' },
    payload: { text: '몰래 지시' },
  });
  assert.equal(rebind.statusCode, 403);
  assert.equal(listSteerNotes(run.id).length, 0);
  const own = await app.inject({
    method: 'POST',
    url: `/api/runs/${run.id}/steer`,
    headers: { host: 'aiteam.localhost:8787', origin: 'http://aiteam.localhost:8787' },
    payload: { text: '대시보드에서 보낸 지시' },
  });
  assert.equal(own.statusCode, 201);
});

// --- GET /api/runs/:id/activity ------------------------------------------------

test('활동 기록: 없는 run은 404, 기본 200줄·최대 500줄, 오래된 것부터', async () => {
  assert.equal((await app.inject({ method: 'GET', url: '/api/runs/no-such-run/activity' })).statusCode, 404);

  const run = newRun();
  assert.deepEqual((await app.inject({ method: 'GET', url: `/api/runs/${run.id}/activity` })).json(), { entries: [] });

  for (let i = 0; i < 520; i++) {
    insertActivity({ runId: run.id, stage: 'backend', role: 'backend', kind: 'read', target: `f${i}` });
  }
  const get = async (q: string) =>
    (await app.inject({ method: 'GET', url: `/api/runs/${run.id}/activity${q}` })).json().entries as Array<{ target: string }>;

  const dflt = await get('');
  assert.equal(dflt.length, 200);
  assert.equal(dflt[0].target, 'f320', '가장 최근 200줄');
  assert.equal(dflt.at(-1)?.target, 'f519', '맨 끝이 가장 최근');
  assert.equal((await get('?limit=5')).length, 5);
  assert.equal((await get('?limit=100000')).length, 500, '최대 500');
  for (const junk of ['?limit=0', '?limit=-3', '?limit=abc', '?limit=']) {
    assert.equal((await get(junk)).length, 200, `${junk} → 기본값`);
  }
  const entry = (await app.inject({ method: 'GET', url: `/api/runs/${run.id}/activity?limit=1` })).json().entries[0];
  assert.deepEqual(Object.keys(entry).sort(), ['at', 'id', 'kind', 'role', 'runId', 'stage', 'target']);
});

// --- handing notes to a stage -----------------------------------------------

test('기다리던 메모는 다음 단계의 프롬프트에 이름표를 달아 들어가고, 한 번만 소비된다', () => {
  const run = newRun();
  const a = insertSteerNote(run.id, '버튼 색은 파란색으로');
  const b = insertSteerNote(run.id, '두 줄짜리\n지시도 괜찮아요');
  const events: WsEvent[] = [];

  const prompt = applySteerNotes({ runId: run.id, stage: 'frontend', promptText: '## Task\n화면 만들기', emit: (e) => events.push(e) });
  assert.ok(prompt.startsWith('## Task\n화면 만들기\n\n'), '원래 프롬프트가 먼저, 지시는 그 뒤');
  assert.ok(prompt.includes(STEER_HEADING));
  assert.match(prompt, /- 버튼 색은 파란색으로/);
  assert.match(prompt, /- 두 줄짜리\n  지시도 괜찮아요/);

  assert.deepEqual(events, [
    { type: 'steer-consumed', runId: run.id, noteId: a.id, stage: 'frontend' },
    { type: 'steer-consumed', runId: run.id, noteId: b.id, stage: 'frontend' },
  ]);
  const stored = listSteerNotes(run.id);
  assert.deepEqual(stored.map((n) => n.consumedStage), ['frontend', 'frontend']);
  assert.ok(stored.every((n) => n.consumedAt && !Number.isNaN(Date.parse(n.consumedAt))));

  // 다음 단계에는 다시 들어가지 않는다.
  const events2: WsEvent[] = [];
  assert.equal(applySteerNotes({ runId: run.id, stage: 'qa', promptText: 'P', emit: (e) => events2.push(e) }), 'P');
  assert.deepEqual(events2, []);
  assert.equal(consumeSteerNotes(run.id, 'qa').length, 0, '두 번 불러도 같은 메모를 두 번 받지 않는다');
});

test('같은 단계를 다시 돌릴 때(한도로 쉰 뒤 재개·재작업)는 이미 받은 메모를 다시 넣는다 — 알림은 다시 보내지 않는다', () => {
  const run = newRun();
  const note = insertSteerNote(run.id, '테스트도 같이 써주세요');
  applySteerNotes({ runId: run.id, stage: 'backend', promptText: 'P' });

  const events: WsEvent[] = [];
  const again = applySteerNotes({ runId: run.id, stage: 'backend', promptText: 'P', emit: (e) => events.push(e) });
  assert.match(again, /테스트도 같이 써주세요/);
  assert.deepEqual(events, []);
  assert.equal(listSteerNotes(run.id)[0].consumedStage, 'backend', '처음 받은 단계가 그대로 남는다');

  // 다른 단계는 이 메모를 받지 않는다.
  assert.equal(applySteerNotes({ runId: run.id, stage: 'qa', promptText: 'P' }), 'P');
  assert.equal(note.consumedStage, null);
});

test('다른 run의 메모는 섞이지 않고, 메모가 없으면 프롬프트는 그대로다', () => {
  const mine = newRun();
  const theirs = newRun();
  insertSteerNote(theirs.id, '남의 지시');
  assert.equal(applySteerNotes({ runId: mine.id, stage: 'pm', promptText: '원문' }), '원문');
  assert.equal(listSteerNotes(theirs.id)[0].consumedAt, null);
  assert.equal(renderSteerSection([]), '');
});

// --- through the real pipeline (fake engine) ----------------------------------

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-steer-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

test('파이프라인: 시작 전 메모는 첫 단계가, 실행 중에 넣은 메모는 그다음에 시작하는 단계가 받는다', async () => {
  const run = newRun();
  const first = insertSteerNote(run.id, '시작 전에 적은 지시');
  const events: WsEvent[] = [];
  let second: SteerNote | undefined;

  const result = await runPipeline({
    runId: run.id,
    task: '끼어들기 시험',
    preset,
    workspacePath: initWorkspace(),
    onEvent: (e) => {
      events.push(e);
      // 첫 단계가 끝나는 순간(= 다음 단계가 시작하기 전)에 사장님이 지시를 덧붙인다.
      if (e.type === 'stage-completed' && !second) second = insertSteerNote(run.id, '실행 중에 덧붙인 지시');
    },
  });
  assert.equal(result.status, 'completed');

  const stages = events.filter((e) => e.type === 'stage-started').map((e) => (e as { stage: string }).stage);
  assert.ok(stages.length >= 2, `단계가 둘 이상이어야 시험이 된다: ${stages.join(',')}`);
  const consumed = events.filter((e) => e.type === 'steer-consumed') as Array<{ noteId: number; stage: string }>;
  assert.deepEqual(
    consumed.map((c) => [c.noteId, c.stage]),
    [[first.id, stages[0]], [second!.id, stages[1]]],
  );
  const stored = listSteerNotes(run.id);
  assert.deepEqual(stored.map((n) => n.consumedStage), [stages[0], stages[1]]);

  // 실행 중 기록도 같이 남는다 (가짜 엔진이 에이전트가 실제로 돈 단계마다 2~3줄 — 자동 승인으로 건너뛴 단계는 없다).
  const activity = await app.inject({ method: 'GET', url: `/api/runs/${run.id}/activity` });
  const entries = activity.json().entries as Array<{ stage: string; role: string }>;
  const seenStages = new Set(entries.map((e) => e.stage));
  assert.ok(entries.length >= 4);
  assert.ok(entries.every((e) => e.role.length > 0));
  assert.ok([...seenStages].every((st) => stages.includes(st)));
  assert.ok(seenStages.has(stages[0]) && seenStages.has(stages[1]));
});
