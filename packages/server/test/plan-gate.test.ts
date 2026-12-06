import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { WsEvent } from '@aiteam/shared';

/**
 * M55-④: the plan gate inside the pipeline. With `holdAfterPlan` the run stops
 * right after the planner's spec, leaves everything resumable, and does not stop
 * a second time once the plan has been approved. Zero tokens: fake engine.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-plan-gate-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';

const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { getRun } = await import('../src/db/runs.js');
const { listArtifactsByRun } = await import('../src/db/artifacts.js');
const { insertTask, updateTask, holdTaskForPlan, releasePlanHold, getTask } = await import('../src/db/tasks.js');
const { listStageTimes, listRunCommits } = await import('../src/db/run-stages.js');
const { peekPlanNote, appendOwnerNote, approvalNote, revisionNote } = await import('../src/orchestrator/plan-gate.js');
const { resolvePreset } = await import('../src/presets/index.js');
const { composePipeline } = await import('../src/presets/compose.js');

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-plan-gate-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

const preset = resolvePreset('build-fix')!; // pm -> devops -> techlead
const types = (runId: string) => listArtifactsByRun(runId).map((a) => a.type);

test('기획이 끝나면 멈춘다 — 실행은 쉬는 상태, 이유는 "계획 확인 대기", 다음 단계는 시작도 안 한다', async () => {
  const ws = initWorkspace();
  const run = createRun({ task: '계획 먼저 테스트', preset, tokenBudget: 200_000 });
  const events: WsEvent[] = [];

  const result = await runPipeline({
    runId: run.id,
    task: '계획 먼저 테스트',
    preset,
    workspacePath: ws,
    holdAfterPlan: true,
    onEvent: (e) => events.push(e),
  });

  assert.equal(result.status, 'paused');
  assert.equal(result.hold, 'plan-approval');
  const after = getRun(run.id)!;
  assert.equal(after.status, 'paused');
  assert.equal(after.lastPauseReason, '계획 확인 대기');
  assert.equal(after.currentStage, 'devops', '다음에 할 단계가 가리켜져야 한다');
  assert.deepEqual(types(run.id), ['plan'], '코드 단계는 시작하지 않았다');
  assert.ok(events.some((e) => e.type === 'run-halted'), '화면이 알 수 있게 멈춤 이벤트를 보낸다');
  assert.ok(!events.some((e) => e.type === 'stage-started' && e.stage === 'devops'));

  // 기획 단계는 시각과 커밋이 남는다 (단계 목록 · 되돌리기용).
  const pm = listStageTimes(run.id).find((t) => t.stage === 'pm');
  assert.ok(pm?.startedAt && pm.endedAt, '기획 단계의 시작·끝 시각');
  assert.equal(listRunCommits(run.id).filter((c) => c.stage === 'pm').length, 1);
});

test('승인 뒤 이어서 돌리면 기획은 건너뛰고, 같은 실행에서 다시 멈추지 않는다', async () => {
  const ws = initWorkspace();
  const run = createRun({ task: '승인 뒤 이어하기', preset, tokenBudget: 200_000 });
  const args = { runId: run.id, task: '승인 뒤 이어하기', preset, workspacePath: ws, holdAfterPlan: true };

  const first = await runPipeline(args);
  assert.equal(first.hold, 'plan-approval');
  const planId = listArtifactsByRun(run.id)[0].id;

  // 승인 = 스케줄러의 보통 재개와 같다: 플래그가 그대로 켜진 채 다시 돈다.
  const second = await runPipeline(args);
  assert.equal(second.status, 'completed', '두 번째 호출은 끝까지 간다');
  assert.equal(second.hold, undefined);
  assert.ok(types(run.id).includes('diff') && types(run.id).includes('review'));
  assert.equal(listArtifactsByRun(run.id).filter((a) => a.type === 'plan').length, 1, '기획은 다시 돌지 않았다');
  assert.equal(listArtifactsByRun(run.id)[0].id, planId);
});

test('planFirst가 꺼져 있으면 멈추지 않는다', async () => {
  const run = createRun({ task: '그냥 진행', preset, tokenBudget: 200_000 });
  const result = await runPipeline({ runId: run.id, task: '그냥 진행', preset, workspacePath: initWorkspace() });
  assert.equal(result.status, 'completed');
});

test('기획 단계가 없는 실행에서는 planFirst가 아무 일도 하지 않는다', async () => {
  const small = composePipeline('backend', 'small'); // 엔지니어 한 명뿐
  assert.ok(!small.stages.some((s) => s.produces === 'plan'));
  const run = createRun({ task: '기획 없는 작업', preset: small, tokenBudget: 200_000 });
  const result = await runPipeline({
    runId: run.id,
    task: '기획 없는 작업',
    preset: small,
    workspacePath: initWorkspace(),
    holdAfterPlan: true,
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.hold, undefined);
});

test('기획이 마지막 단계면 기다릴 다음 단계가 없으니 멈추지 않는다', async () => {
  const onlyPlan = { name: 'only-plan', stages: [preset.stages[0]] };
  const run = createRun({ task: '기획만', preset: onlyPlan, tokenBudget: 200_000 });
  const result = await runPipeline({
    runId: run.id,
    task: '기획만',
    preset: onlyPlan,
    workspacePath: initWorkspace(),
    holdAfterPlan: true,
  });
  assert.equal(result.status, 'completed');
});

test('오너의 메모는 승인 뒤 처음 실제로 도는 단계에만 들어가고, 한 번만 쓰인다', async () => {
  const ws = initWorkspace();
  const prompt = '메모 전달 테스트';
  const run = createRun({ task: prompt, preset, tokenBudget: 200_000 });
  const task = insertTask({ id: randomUUID(), prompt, preset: 'build-fix', workspacePath: ws, planFirst: true });
  updateTask(task.id, { runId: run.id, status: 'running' });
  const args = { runId: run.id, task: prompt, preset, workspacePath: ws, holdAfterPlan: true };

  await runPipeline(args);
  assert.ok(holdTaskForPlan(task.id));
  assert.equal(getTask(task.id)!.holdReason, 'plan-approval');
  assert.equal(peekPlanNote(run.id), null, '메모를 남기기 전에는 없다');

  assert.ok(releasePlanHold(task.id, approvalNote('로그인은 빼 주세요')));
  assert.match(peekPlanNote(run.id) ?? '', /로그인은 빼 주세요/);

  // stage-started는 프롬프트를 만들기 직전에 나간다: 그 시점에 devops에게는
  // 메모가 있고, devops가 끝난 뒤 시작하는 techlead 때는 이미 없어야 한다.
  const seen: Record<string, boolean> = {};
  const result = await runPipeline({
    ...args,
    onEvent: (e) => {
      if (e.type === 'stage-started') seen[e.stage] = peekPlanNote(run.id) !== null;
    },
  });
  assert.equal(result.status, 'completed');
  assert.equal(seen.devops, true, '첫 단계는 메모를 받는다');
  assert.equal(seen.techlead, false, '두 번째 단계는 받지 않는다');
  assert.equal(peekPlanNote(run.id), null);
});

test('한도에 걸려 중간에 끊긴 단계는 메모를 잃지 않고, 다시 돌 때 다시 받는다', async () => {
  const ws = initWorkspace();
  const prompt = '한도 걸린 단계 메모';
  const run = createRun({ task: prompt, preset, tokenBudget: 200_000 });
  const task = insertTask({ id: randomUUID(), prompt, preset: 'build-fix', workspacePath: ws, planFirst: true });
  updateTask(task.id, { runId: run.id, status: 'running' });
  const args = { runId: run.id, task: prompt, preset, workspacePath: ws, holdAfterPlan: true };

  await runPipeline(args);
  holdTaskForPlan(task.id);
  releasePlanHold(task.id, approvalNote('테스트도 같이 돌려 주세요'));

  process.env.AITEAM_TEST_RL_STAGE = 'devops';
  try {
    const limited = await runPipeline(args);
    assert.equal(limited.status, 'paused');
    assert.equal(limited.hold, undefined, '한도로 쉬는 것은 오너 확인 대기가 아니다');
    assert.ok(peekPlanNote(run.id), '끝내지 못한 단계는 메모를 쓴 게 아니다');
  } finally {
    delete process.env.AITEAM_TEST_RL_STAGE;
  }

  const done = await runPipeline(args);
  assert.equal(done.status, 'completed');
  assert.equal(peekPlanNote(run.id), null);
});

test('메모 문구: 본문 끝에 붙이고, 없으면 그대로 둔다', () => {
  assert.equal(appendOwnerNote('본문', null), '본문');
  assert.equal(appendOwnerNote('본문', '메모'), '본문\n\n메모');
  const note = revisionNote('이전 계획 내용', '범위를 줄여 주세요');
  assert.match(note, /이전 계획 내용/);
  assert.match(note, /범위를 줄여 주세요/);
  assert.match(revisionNote('', '고쳐 주세요'), /남아 있지 않아요/);
});
