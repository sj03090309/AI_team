import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Forecast } from '@aiteam/shared';

/**
 * M55 ⑤: "언제 끝나요?" — a plain guess from how long recent runs took. The math
 * is a pure function; the route only gathers its inputs.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-forecast-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';

const { computeForecast } = await import('../src/http/routes/forecast.js');
const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { getDb } = await import('../src/db/index.js');
const { insertTask, updateTask } = await import('../src/db/tasks.js');
const { updateQuotaState } = await import('../src/db/quota.js');
const { config } = await import('../src/config.js');

const MIN = 60_000;
const NOW = new Date('2026-12-06T12:00:00.000Z');
const at = (minutesFromNow: number) => new Date(NOW.getTime() + minutesFromNow * MIN).toISOString();
const input = (over: Partial<Parameters<typeof computeForecast>[0]> = {}) => ({
  remainingTasks: 4,
  runDurationsMs: [20 * MIN, 30 * MIN, 25 * MIN],
  concurrency: 2,
  now: NOW,
  sleepUntil: null,
  ...over,
});

test('중간값 × 남은 작업 ÷ 동시 실행 수로 끝나는 시각을 어림한다', () => {
  const f = computeForecast(input());
  assert.equal(f.remainingTasks, 4);
  assert.equal(f.typicalRunMinutes, 25, '20·25·30분의 중간값');
  assert.equal(f.sampleSize, 3);
  assert.equal(f.etaAt, at(50), '4개 × 25분 ÷ 2');
  assert.equal(f.basis, '최근 끝난 3개 작업의 중간값(25분)으로 어림했어요 — 사용 한도로 쉬는 시간은 빼지 않았어요');
});

test('짝수 개의 중간값은 가운데 둘의 평균을 반올림하고, 순서는 상관없다', () => {
  const f = computeForecast(input({ runDurationsMs: [31 * MIN, 10 * MIN, 22 * MIN, 12 * MIN], remainingTasks: 1, concurrency: 1 }));
  assert.equal(f.typicalRunMinutes, 17, '(12+22)/2');
  assert.equal(f.sampleSize, 4);
  assert.equal(f.etaAt, at(17));
  // 이상하게 오래 걸린 한 번이 중간값을 끌고 가지 않는다.
  assert.equal(computeForecast(input({ runDurationsMs: [10, 11, 12, 13, 600].map((m) => m * MIN) })).typicalRunMinutes, 12);
  assert.equal(computeForecast(input({ runDurationsMs: [22.6 * MIN] })).typicalRunMinutes, 23, '반올림');
});

test('끝난 작업이 없으면 시각 없이 이유만 말한다', () => {
  const f = computeForecast(input({ runDurationsMs: [] }));
  assert.deepEqual(f, {
    remainingTasks: 4,
    typicalRunMinutes: null,
    sampleSize: 0,
    etaAt: null,
    basis: '끝난 작업이 아직 없어서 어림할 수 없어요',
  });
});

test('남은 작업이 없으면 시각이 없다 (기록이 있어도)', () => {
  const f = computeForecast(input({ remainingTasks: 0 }));
  assert.equal(f.etaAt, null);
  assert.equal(f.remainingTasks, 0);
  assert.equal(f.typicalRunMinutes, 25);
  assert.equal(f.basis, '남은 작업이 없어요');
  assert.equal(computeForecast(input({ remainingTasks: 0, runDurationsMs: [] })).etaAt, null);
});

test('사용 한도로 쉬는 중이면 깨어나는 시각부터 센다 — 이미 지난 시각이면 지금부터', () => {
  const sleeping = computeForecast(input({ sleepUntil: at(90) }));
  assert.equal(sleeping.etaAt, at(90 + 50));
  assert.match(sleeping.basis, /쉬고 있어서 풀리는 시각부터/);
  assert.match(sleeping.basis, /^최근 끝난 3개 작업의 중간값\(25분\)/);

  const stale = computeForecast(input({ sleepUntil: at(-10) }));
  assert.equal(stale.etaAt, at(50));
  assert.doesNotMatch(stale.basis, /풀리는 시각부터/);
  assert.equal(computeForecast(input({ sleepUntil: 'not a date' })).etaAt, at(50), '읽을 수 없는 시각은 무시');
});

test('경계값: 남은 게 동시 실행 수보다 적으면 한 번 분량 아래로 내려가지 않는다', () => {
  assert.equal(computeForecast(input({ remainingTasks: 1, concurrency: 4 })).etaAt, at(25));
  assert.equal(computeForecast(input({ remainingTasks: 2, concurrency: 4 })).etaAt, at(25));
  assert.equal(computeForecast(input({ remainingTasks: 3, concurrency: 1 })).etaAt, at(75));
  // 동시 실행 수가 0·음수·소수여도 0으로 나누지 않는다.
  for (const concurrency of [0, -2, 0.5, Number.NaN]) {
    const f = computeForecast(input({ remainingTasks: 2, concurrency }));
    assert.equal(f.etaAt, at(50), `concurrency=${concurrency}`);
  }
  assert.equal(computeForecast(input({ remainingTasks: Number.NaN })).etaAt, null, '셀 수 없는 개수는 0개로 본다');
  assert.equal(computeForecast(input({ remainingTasks: 1e18 })).etaAt, null, '표현할 수 없는 시각은 만들지 않는다');
  // 1분도 안 걸린 기록뿐이어도 "지금 끝나요"라고 하지 않는다.
  const quick = computeForecast(input({ runDurationsMs: [5_000, 8_000], remainingTasks: 3, concurrency: 1 }));
  assert.equal(quick.typicalRunMinutes, 1);
  assert.equal(quick.etaAt, at(3));
  // 망가진 기록(0·음수·NaN)은 표본에서 뺀다.
  const dirty = computeForecast(input({ runDurationsMs: [0, -5 * MIN, Number.NaN, 40 * MIN] }));
  assert.equal(dirty.sampleSize, 1);
  assert.equal(dirty.typicalRunMinutes, 40);
});

// --- the route ---------------------------------------------------------------

const app = Fastify();
registerHttpRoutes(app);
await app.ready();
const forecast = async () => (await app.inject({ method: 'GET', url: '/api/forecast' })).json() as Forecast;

function addRun(status: string, minutes: number, endedAgoMin = 0) {
  const end = Date.now() - endedAgoMin * MIN;
  getDb()
    .prepare(
      `INSERT INTO runs (id, preset, task, status, token_budget, cost_budget_usd, created_at, updated_at)
       VALUES (?, 'auto', 't', ?, 1000, 0, ?, ?)`,
    )
    .run(randomUUID(), status, new Date(end - minutes * MIN).toISOString(), new Date(end).toISOString());
}
function addTask(status: string, workspacePath: string, engine: 'claude' | 'codex' = 'claude') {
  const t = insertTask({ id: randomUUID(), prompt: 'p', preset: 'auto', workspacePath, engine });
  updateTask(t.id, { status: status as 'pending' });
  return t;
}

test('GET /api/forecast: 기록도 남은 작업도 없으면 어림하지 않는다', async () => {
  const f = await forecast();
  assert.equal(f.remainingTasks, 0);
  assert.equal(f.etaAt, null);
  assert.equal(f.sampleSize, 0);
});

test('GET /api/forecast: 최근 20개 완료 run의 중간값, pending·paused·running만 남은 작업으로 센다', async () => {
  // 오래된 10분짜리 5개 + 최근 60분짜리 20개 — 최근 20개만 보면 중간값은 60분이다.
  for (let i = 0; i < 5; i++) addRun('completed', 10, 5000 + i);
  for (let i = 0; i < 20; i++) addRun('completed', 60, i);
  addRun('failed', 1, 0); // 실패·취소는 표본이 아니다
  addRun('cancelled', 1, 0);

  for (const status of ['pending', 'paused', 'running']) addTask(status, `/proj/a-${status}`);
  for (const status of ['completed', 'failed', 'cancelled', 'needs-review']) addTask(status, `/proj/done-${status}`);

  const before = Date.now();
  const f = await forecast();
  assert.equal(f.remainingTasks, 3);
  assert.equal(f.sampleSize, 20);
  assert.equal(f.typicalRunMinutes, 60);
  // 폴더가 셋이라 동시 실행 수는 설정값(보통 2)까지 — 3 × 60 ÷ lanes.
  const lanes = Math.min(config.maxConcurrentRuns, 3);
  const expectedMin = Math.max(60, (3 * 60) / lanes);
  const eta = Date.parse(f.etaAt!);
  assert.ok(Math.abs(eta - (before + expectedMin * MIN)) < 5_000, `eta ${f.etaAt}`);
  assert.match(f.basis, /^최근 끝난 20개 작업의 중간값\(60분\)/);
});

test('GET /api/forecast: 작업이 한 폴더에 몰려 있으면 동시에 못 돌리니 한 줄로 센다', async () => {
  // 위 시험의 작업은 지우고, 같은 폴더의 작업 4개만 남긴다.
  getDb().exec('DELETE FROM tasks');
  for (let i = 0; i < 4; i++) addTask('pending', '/proj/one-folder');
  const before = Date.now();
  const f = await forecast();
  assert.equal(f.remainingTasks, 4);
  assert.ok(Math.abs(Date.parse(f.etaAt!) - (before + 4 * 60 * MIN)) < 5_000, '4개 × 60분 ÷ 1');
});

test('GET /api/forecast: 남은 작업이 쓰는 엔진이 한도로 쉬는 중일 때만 그 깨어나는 시각을 반영한다', async () => {
  getDb().exec('DELETE FROM tasks');
  addTask('pending', '/proj/claude-only', 'claude');
  const wake = new Date(Date.now() + 3 * 60 * MIN).toISOString();
  updateQuotaState({ sleeping: true, sleepUntil: wake }, 'codex');

  const claudeOnly = await forecast();
  assert.ok(Date.parse(claudeOnly.etaAt!) < Date.parse(wake), 'Codex만 쉬면 Claude 작업은 그대로 간다');

  addTask('pending', '/proj/codex-too', 'codex');
  const withCodex = await forecast();
  assert.ok(Date.parse(withCodex.etaAt!) >= Date.parse(wake) + 59 * MIN, '쉬는 엔진의 작업이 있으면 깨어난 뒤부터 센다');
  assert.match(withCodex.basis, /쉬고 있어서/);
  updateQuotaState({ sleeping: false, sleepUntil: null }, 'codex');
});
