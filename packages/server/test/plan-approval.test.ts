import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * M55-④: plan approval end to end — the real scheduler and the real routes on
 * the fake engine. A task with planFirst stops after the planner; nothing the
 * scheduler does (a tick, a restart) resumes it; the owner's approve/revise do.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-plan-approval-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-plan-approval-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');
const { getTask, findNextTask } = await import('../src/db/tasks.js');
const { getRun } = await import('../src/db/runs.js');
const { listArtifactsByRun } = await import('../src/db/artifacts.js');
const { peekPlanNote } = await import('../src/orchestrator/plan-gate.js');

const app = Fastify();
registerHttpRoutes(app);
await app.ready();

after(() => stopSchedulerForTests());

async function waitFor(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(25);
  }
  assert.fail(`시간 안에 안 됨: ${what}`);
}

/** Restart the scheduler: a fresh boot recovery and an immediate tick. */
function restartScheduler(): void {
  stopSchedulerForTests();
  startScheduler();
}

async function createTask(body: Record<string, unknown>) {
  const res = await app.inject({ method: 'POST', url: '/api/tasks', payload: { preset: 'build-fix', ...body } });
  assert.equal(res.statusCode, 201, res.body);
  return res.json() as { id: string; planFirst?: boolean; status: string };
}

const post = (url: string, payload?: unknown) => app.inject({ method: 'POST', url, payload: payload as object });

test('계획 먼저 작업은 기획 뒤에 멈추고, 어떤 재시작·틱으로도 저절로 재개되지 않는다', async () => {
  const ws = initWorkspace();
  const a = await createTask({ prompt: 'A 계획 먼저', workspacePath: ws, planFirst: true });
  const b = await createTask({ prompt: 'B 같은 폴더의 다음 작업', workspacePath: ws });
  assert.equal(a.planFirst, true);

  startScheduler();
  await waitFor(() => getTask(a.id)?.holdReason === 'plan-approval', 'A가 계획 확인 대기');

  const held = getTask(a.id)!;
  assert.equal(held.status, 'paused');
  assert.equal(getRun(held.runId!)!.status, 'paused');
  assert.equal(getRun(held.runId!)!.lastPauseReason, '계획 확인 대기');
  assert.deepEqual(listArtifactsByRun(held.runId!).map((x) => x.type), ['plan']);

  // 같은 폴더의 뒤 작업은 기다린다 — 실패한 작업 뒤에 서는 것과 같은 규칙.
  assert.equal(getTask(b.id)!.status, 'pending');
  const list = (await app.inject({ method: 'GET', url: '/api/tasks' })).json() as { blockedTaskIds: string[] };
  assert.ok(list.blockedTaskIds.includes(b.id), 'B는 보류로 보여야 한다');
  assert.equal(findNextTask(), undefined, '스케줄러가 고를 일이 없다');

  // 단계 목록: 기획은 끝났고 나머지는 아직.
  const stages = (await app.inject({ method: 'GET', url: `/api/runs/${held.runId}/stages` })).json() as {
    stages: Array<{ stage: string; status: string }>;
  };
  assert.deepEqual(stages.stages.map((s) => `${s.stage}:${s.status}`), ['pm:completed', 'devops:pending', 'techlead:pending']);

  // 서버를 다시 켜는 것(부팅 복구 + 첫 틱)도 보류를 풀지 못한다.
  restartScheduler();
  await sleep(600);
  const still = getTask(a.id)!;
  assert.equal(still.status, 'paused');
  assert.equal(still.holdReason, 'plan-approval');
  assert.equal(getTask(b.id)!.status, 'pending');
  assert.deepEqual(listArtifactsByRun(held.runId!).map((x) => x.type), ['plan'], '코드 단계가 시작되지 않았다');

  // 다시 시도(retry)는 멈춘 일에만 열려 있고, 계획 대기 중인 일은 거절한다.
  assert.equal((await post(`/api/tasks/${a.id}/retry`)).statusCode, 400);

  // 승인 + 메모 → 풀리고, 나머지가 돌고, 뒤 작업도 이어서 돈다.
  const approved = await post(`/api/tasks/${a.id}/approve-plan`, { note: '  로그인은 빼 주세요  ' });
  assert.equal(approved.statusCode, 200, approved.body);
  assert.deepEqual(approved.json(), { approved: true });
  assert.equal(getTask(a.id)!.holdReason, null);
  assert.match(peekPlanNote(held.runId!) ?? '', /로그인은 빼 주세요/);
  assert.equal(getRun(held.runId!)!.lastPauseReason, null, '"계획 확인 대기"가 남아 있으면 안 된다');

  // 두 번 누르면(더블클릭) 두 번째는 막힌다 — 메모가 두 번 들어가지 않게.
  const again = await post(`/api/tasks/${a.id}/approve-plan`, {});
  assert.equal(again.statusCode, 409);
  assert.match(again.json().error, /계획 확인을 기다리는/);

  restartScheduler();
  await waitFor(() => getTask(a.id)!.status === 'completed' && getTask(b.id)!.status === 'completed', 'A, B 완료');
  assert.deepEqual(
    listArtifactsByRun(held.runId!).map((x) => x.type).sort(),
    ['diff', 'plan', 'review'],
    '기획은 다시 돌지 않고 나머지 단계만 돌았다',
  );
  assert.equal(peekPlanNote(held.runId!), null, '메모는 한 번 쓰이고 사라졌다');
  stopSchedulerForTests();
});

test('계획 수정 요청: 계획을 지우고 피드백과 함께 기획을 다시 돌린 뒤, 다시 멈춘다', async () => {
  const ws = initWorkspace();
  const t = await createTask({ prompt: '수정할 계획', workspacePath: ws, planFirst: true });

  startScheduler();
  await waitFor(() => getTask(t.id)?.holdReason === 'plan-approval', '첫 계획 대기');
  const runId = getTask(t.id)!.runId!;
  const firstPlan = listArtifactsByRun(runId).find((a) => a.type === 'plan')!;
  stopSchedulerForTests();

  // 잘못된 요청은 아무것도 바꾸지 않는다.
  assert.equal((await post(`/api/tasks/${t.id}/revise-plan`, { feedback: '' })).statusCode, 400);
  assert.equal((await post(`/api/tasks/${t.id}/revise-plan`, { feedback: '   ' })).statusCode, 400);
  assert.equal((await post(`/api/tasks/${t.id}/revise-plan`, { feedback: 'x'.repeat(2001) })).statusCode, 400);
  assert.equal((await post(`/api/tasks/${t.id}/revise-plan`, {})).statusCode, 400);
  assert.equal((await post(`/api/tasks/${t.id}/approve-plan`, { note: 'x'.repeat(2001) })).statusCode, 400);
  assert.equal(getTask(t.id)!.holdReason, 'plan-approval', '거절된 요청은 보류를 풀지 않는다');
  assert.equal((await post(`/api/tasks/nope/revise-plan`, { feedback: '범위를 줄여 주세요' })).statusCode, 404);

  const revised = await post(`/api/tasks/${t.id}/revise-plan`, { feedback: '범위를 줄여 주세요' });
  assert.equal(revised.statusCode, 200, revised.body);
  assert.deepEqual(revised.json(), { revising: true });
  assert.equal(getTask(t.id)!.holdReason, null);
  assert.ok(!listArtifactsByRun(runId).some((a) => a.type === 'plan'), '옛 계획은 치워져 기획이 정말 다시 돈다');
  const note = peekPlanNote(runId) ?? '';
  assert.match(note, /범위를 줄여 주세요/);
  assert.match(note, /이전 계획/);

  // 이미 풀린 일에 또 수정 요청을 보내면 거절.
  assert.equal((await post(`/api/tasks/${t.id}/revise-plan`, { feedback: '또' })).statusCode, 409);

  startScheduler();
  await waitFor(() => {
    const task = getTask(t.id)!;
    return task.holdReason === 'plan-approval' && listArtifactsByRun(runId).some((a) => a.type === 'plan');
  }, '새 계획 뒤 다시 대기');
  const secondPlan = listArtifactsByRun(runId).find((a) => a.type === 'plan')!;
  assert.notEqual(secondPlan.id, firstPlan.id, '새로 쓴 계획이다');
  assert.equal(peekPlanNote(runId), null, '기획 단계가 피드백을 받고 나면 사라진다');
  assert.deepEqual(listArtifactsByRun(runId).map((a) => a.type), ['plan'], '코드 단계로 넘어가지 않았다');
  stopSchedulerForTests();
});

test('계획 대기 중이 아닌 작업에는 승인도 수정도 409 (한국어 안내)', async () => {
  const ws = initWorkspace();
  const t = await createTask({ prompt: '대기 아님', workspacePath: ws });
  for (const url of [`/api/tasks/${t.id}/approve-plan`, `/api/tasks/${t.id}/revise-plan`]) {
    const res = await post(url, { feedback: '고쳐 주세요' });
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, /계획 확인을 기다리는/);
  }
  assert.equal((await post('/api/tasks/없는-작업/approve-plan', {})).statusCode, 404);
});

test('planFirst: 생성·일괄 생성에서 받고, 수정은 시작 전에만 된다', async () => {
  const ws = initWorkspace();
  const single = await createTask({ prompt: '단건', workspacePath: ws, planFirst: true });
  assert.equal(single.planFirst, true);
  const plain = await createTask({ prompt: '기본값', workspacePath: ws });
  assert.equal(plain.planFirst, false, '안 주면 꺼져 있다');

  const batch = await post('/api/tasks/batch', { prompts: ['하나', '둘'], workspacePath: ws, preset: 'build-fix', planFirst: true });
  assert.equal(batch.statusCode, 201, batch.body);
  assert.ok((batch.json().tasks as Array<{ planFirst: boolean }>).every((x) => x.planFirst === true));

  const bad = await post('/api/tasks', { prompt: 'x', workspacePath: ws, planFirst: 'yes' });
  assert.equal(bad.statusCode, 400);

  const on = await app.inject({ method: 'PATCH', url: `/api/tasks/${plain.id}`, payload: { planFirst: true } });
  assert.equal(on.statusCode, 200);
  assert.equal(on.json().planFirst, true);
  const off = await app.inject({ method: 'PATCH', url: `/api/tasks/${plain.id}`, payload: { planFirst: false } });
  assert.equal(off.json().planFirst, false);

  // 시작한 뒤에는 바꿀 수 없다.
  const { updateTask } = await import('../src/db/tasks.js');
  updateTask(plain.id, { status: 'paused' });
  const late = await app.inject({ method: 'PATCH', url: `/api/tasks/${plain.id}`, payload: { planFirst: true } });
  assert.equal(late.statusCode, 400);
  assert.match(late.json().error, /아직 시작하지 않은/);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/tasks/없는-작업', payload: { planFirst: true } })).statusCode, 404);
});
