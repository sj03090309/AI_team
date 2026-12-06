import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * M59 작업 판정, end to end: what the routes store (request, solo, precheck),
 * that the scheduler's planner, the stage list on screen and the model choice
 * all read the owner's own words, and that a schedule records — never asks.
 */

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'aiteam-judging-routes-')), 'test.sqlite');
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_SCHEDULES = '0';
delete process.env.GITHUB_TOKEN;
delete process.env.GH_TOKEN;
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { insertTask, updateTask, getTask } = await import('../src/db/tasks.js');
const { insertRun } = await import('../src/db/runs.js');
const { insertArtifact } = await import('../src/db/artifacts.js');
const { listLedgerByRun } = await import('../src/db/ledger.js');
const { getSchedule } = await import('../src/db/schedules.js');
const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { composeSolo, planForTask } = await import('../src/presets/compose.js');
const { queueTaskFromSchedule } = await import('../src/schedules/index.js');
const { config } = await import('../src/config.js');
const app = Fastify();
registerHttpRoutes(app);
await app.ready();

function workspace(): string {
  const path = mkdtempSync(join(tmpdir(), 'aiteam-judging-ws-'));
  execFileSync('git', ['init', '-q', '.'], { cwd: path });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: path });
  return path;
}

const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
const patch = (id: string, payload: object) => app.inject({ method: 'PATCH', url: `/api/tasks/${id}`, payload });

function completedParent(path: string, files: string[] = []) {
  const runId = randomUUID();
  insertRun({ id: runId, preset: 'auto', task: '할 일 앱', tokenBudget: 1000, costBudgetUsd: 0 });
  if (files.length > 0) {
    insertArtifact({
      id: randomUUID(),
      runId,
      type: 'diff',
      producedBy: 'backend',
      parentIds: [],
      payload: { summary: '만들었어요', baseSha: 'a', commitSha: 'b', filesChanged: files, patch: '' },
    });
  }
  const parent = insertTask({
    id: randomUUID(),
    prompt: `인증 시스템 전체를 리팩터링해줘. ${'요구사항이 많아요. '.repeat(60)}`,
    preset: 'auto',
    workspacePath: path,
    engine: 'claude',
  });
  return updateTask(parent.id, { status: 'completed', runId })!;
}

test('POST /api/tasks/precheck: 스케줄러와 같은 팀과 "팀이 못 하는 일"을 함께 돌려준다', async () => {
  const res = await post('/api/tasks/precheck', { prompt: '커밋 푸시해줘', solo: true, engine: 'claude' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(body.stages, ['backend']);
  assert.match(body.reason, /혼자 빠르게/);
  assert.deepEqual(body.warnings.map((w: { code: string }) => w.code), ['push']);

  const empty = await post('/api/tasks/precheck', { prompt: '   ' });
  assert.equal(empty.statusCode, 400);
  assert.match(empty.json().error, /먼저 적어/);
});

test('POST /api/tasks · batch: 혼자 빠르게와 점검 결과가 작업에 남는다 (막지는 않는다)', async () => {
  const path = workspace();
  const res = await post('/api/tasks', { prompt: '다 되면 배포까지 해줘', workspacePath: path, solo: true, engine: 'claude' });
  assert.equal(res.statusCode, 201);
  const task = res.json();
  assert.equal(task.solo, true);
  assert.equal(task.request, null);
  assert.deepEqual(task.precheck.map((w: { code: string }) => w.code), ['deploy']);
  assert.equal(getTask(task.id)!.precheck![0].code, 'deploy');

  const batch = await post('/api/tasks/batch', { prompts: ['커밋 푸시해줘', '오타 고쳐줘'], workspacePath: path, solo: true });
  assert.equal(batch.statusCode, 201);
  const [first, second] = batch.json().tasks;
  assert.equal(first.solo && second.solo, true);
  assert.deepEqual(first.precheck.map((w: { code: string }) => w.code), ['push']);
  assert.deepEqual(second.precheck, []);
});

test('이어서 작업: 새 요청이 따로 남고, 팀·단계 목록·모델은 그것만 보고 정해진다', async () => {
  const path = workspace();
  const parent = completedParent(path);
  const request = 'memory-keeper 플러그인 연결해서 커밋 푸시해줘';
  const res = await post(`/api/tasks/${parent.id}/follow-up`, { prompt: request });
  assert.equal(res.statusCode, 201);
  const created = getTask(res.json().id)!;
  assert.equal(created.request, request);
  assert.ok(created.prompt.length > 600 && created.prompt.endsWith(request), '에이전트가 받는 전체 프롬프트는 그대로');
  assert.deepEqual(created.precheck!.map((w) => w.code), ['push']);
  assert.deepEqual(planForTask(created).preset.stages.map((s) => s.stage), ['backend']);

  // The stage list the detail page draws comes from the same planner.
  const run = createRun({ task: created.prompt, preset: planForTask(created).preset });
  updateTask(created.id, { runId: run.id });
  const stages = await app.inject({ method: 'GET', url: `/api/runs/${run.id}/stages` });
  assert.deepEqual(stages.json().stages.map((s: { stage: string }) => s.stage), ['backend']);
});

test('줄 코멘트 반영은 담당 한 명 고정, 점검은 오너가 쓴 말만 (인용된 코드 줄은 아님)', async () => {
  const path = workspace();
  const parent = completedParent(path, ['web/src/App.tsx']);
  const res = await post(`/api/tasks/${parent.id}/review-comments`, {
    comments: [
      { file: 'web/src/App.tsx', line: 12, side: 'new', lineText: 'await exec("git push")', text: '버튼 이름을 바꿔 주세요' },
    ],
  });
  assert.equal(res.statusCode, 201);
  const created = getTask(res.json().task.id)!;
  assert.equal(created.solo, true);
  assert.deepEqual(created.precheck, []);
  assert.deepEqual(planForTask(created).preset.stages.map((s) => s.stage), ['frontend']);
});

test('PATCH: 혼자 빠르게는 시작 전에만 바꾸고, 요청을 고치면 판정도 다시 한다', async () => {
  const path = workspace();
  const parent = completedParent(path);
  const followUp = (await post(`/api/tasks/${parent.id}/follow-up`, { prompt: '알림 기능도 넣어줘' })).json();

  const on = await patch(followUp.id, { solo: true });
  assert.equal(on.statusCode, 200);
  assert.equal(on.json().solo, true);

  // Reworded with the heading kept: the new words after it are the request.
  const reworded = await patch(followUp.id, { prompt: followUp.prompt.replace('알림 기능도 넣어줘', '알림 기능도 넣고 푸시해줘') });
  assert.equal(reworded.json().request, '알림 기능도 넣고 푸시해줘');
  assert.deepEqual(reworded.json().precheck.map((w: { code: string }) => w.code), ['push']);

  // Rewritten from scratch: the whole text is the request now.
  const rewritten = await patch(followUp.id, { prompt: '로그인 화면 문구만 바꿔줘' });
  assert.equal(rewritten.json().request, null);
  assert.deepEqual(rewritten.json().precheck, []);

  updateTask(followUp.id, { status: 'running' });
  const late = await patch(followUp.id, { solo: false });
  assert.equal(late.statusCode, 400);
  assert.match(late.json().error, /혼자 빠르게/);
});

test('예약: 혼자 빠르게를 들고 있다가 넣는 작업에 붙이고, 점검 결과는 기록만 하고 진행한다', async () => {
  const path = workspace();
  const res = await post('/api/schedules', {
    prompt: '밤마다 테스트 돌리고 커밋 푸시해줘',
    workspacePath: path,
    repeat: 'daily',
    timeOfDay: '02:00',
    solo: true,
    engine: 'claude',
  });
  assert.equal(res.statusCode, 201);
  const schedule = getSchedule(res.json().id)!;
  assert.equal(schedule.solo, true);

  const task = queueTaskFromSchedule(schedule);
  assert.equal(task.status, 'pending', '사람이 없으니 묻지 않고 그대로 넣는다');
  assert.equal(task.solo, true);
  assert.deepEqual(task.precheck!.map((w) => w.code), ['push']);

  const off = await app.inject({ method: 'PATCH', url: `/api/schedules/${schedule.id}`, payload: { solo: false } });
  assert.equal(off.json().solo, false);
});

test('모델 선택: 이어서 작업은 앞의 긴 맥락이 아니라 새 요청 길이로 Opus/Sonnet을 고른다', async () => {
  const task = `## 이어서 하는 작업입니다\n${'이전 작업 설명이 길어요. '.repeat(60)}\n\n## 이번에 추가로 해야 할 일\n버튼 문구 바꿔줘`;
  assert.ok(task.length > 600);
  const preset = composeSolo('backend', 'small');

  const judged = createRun({ task, preset });
  await runPipeline({ runId: judged.id, task, request: '버튼 문구 바꿔줘', preset, workspacePath: workspace(), engine: 'claude' });
  assert.equal(listLedgerByRun(judged.id)[0].model, config.models.sonnet);

  const whole = createRun({ task, preset });
  await runPipeline({ runId: whole.id, task, preset, workspacePath: workspace(), engine: 'claude' });
  assert.equal(listLedgerByRun(whole.id)[0].model, config.models.opus, '새 요청을 안 주면 예전처럼 전체를 본다');
});
