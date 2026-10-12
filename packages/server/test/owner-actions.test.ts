import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * M46: the owner's one-press answers — accept a 봐주세요 as-is, clear the
 * suggestion panel, see (after the fact) that the queue is stuck on a login —
 * plus the guards that keep those presses honest.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-owner-actions-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
delete process.env.GITHUB_TOKEN;
delete process.env.GH_TOKEN;

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-owner-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { insertTask, getTask, updateTask } = await import('../src/db/tasks.js');
const { insertBacklogItem, listBacklog } = await import('../src/db/backlog.js');
const { MAX_OPEN_SCOUT_IDEAS, SCOUT_SOURCE, scoutForIdeas, openScoutIdeaCount } = await import(
  '../src/scout/index.js'
);
const { reasonForDisplay, verdictGist } = await import('@aiteam/shared');

const app = Fastify();
registerHttpRoutes(app);
await app.ready();

test('봐주세요 작업은 "이대로 괜찮아요"로 완료 처리할 수 있다', async () => {
  const task = insertTask({ id: randomUUID(), prompt: '받아들이기', preset: 'auto', workspacePath: initWorkspace() });
  updateTask(task.id, { status: 'needs-review' });

  const res = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/accept` });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().accepted, true);
  assert.equal(getTask(task.id)!.status, 'completed');
});

test('봐주세요가 아닌 작업은 받아들이기를 거절한다', async () => {
  const task = insertTask({ id: randomUUID(), prompt: '실패한 일', preset: 'auto', workspacePath: initWorkspace() });
  updateTask(task.id, { status: 'failed' });

  const res = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/accept` });
  assert.equal(res.statusCode, 400);
  assert.equal(getTask(task.id)!.status, 'failed', '상태가 바뀌면 안 된다');
});

test('진행 중인 작업은 목록에서 지울 수 없다 (먼저 취소)', async () => {
  const task = insertTask({ id: randomUUID(), prompt: '도는 중', preset: 'auto', workspacePath: initWorkspace() });
  updateTask(task.id, { status: 'running' });

  const res = await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}` });
  assert.equal(res.statusCode, 409);
  assert.ok(getTask(task.id), '행이 남아 있어야 한다');

  updateTask(task.id, { status: 'cancelled' });
  const after = await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}` });
  assert.equal(after.statusCode, 204);
});

test('비서 제안만 골라서 한꺼번에 치울 수 있고, 팀 제안은 남는다', async () => {
  const ws = initWorkspace();
  insertBacklogItem({ title: '팀 제안', detail: 'd', source: 'ceo', workspacePath: ws });
  for (let i = 0; i < 3; i++) {
    insertBacklogItem({ title: `찾아온 것 ${i}`, detail: 'd', source: SCOUT_SOURCE, workspacePath: '' });
  }

  const res = await app.inject({
    method: 'POST',
    url: '/api/backlog/dismiss-all',
    payload: { source: SCOUT_SOURCE },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().dismissed, 3);
  const open = listBacklog();
  assert.deepEqual(
    open.map((b) => b.source),
    ['ceo'],
  );
  // Dismissed, not deleted: the scout still sees them, so it won't re-suggest.
  assert.equal(listBacklog(true).filter((b) => b.status === 'dismissed').length, 3);
});

test('안 본 비서 제안이 쌓여 있으면 더 찾으러 가지 않는다', async () => {
  for (let i = 0; i < MAX_OPEN_SCOUT_IDEAS; i++) {
    insertBacklogItem({ title: `쌓인 것 ${i}`, detail: 'd', source: SCOUT_SOURCE, workspacePath: '' });
  }
  assert.equal(openScoutIdeaCount(), MAX_OPEN_SCOUT_IDEAS);
  // Returns before any network or model call — this would otherwise reach out.
  assert.equal(await scoutForIdeas(), 0);
});

test('사용량 상태에 로그인 멈춤 여부가 함께 온다', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/quota' });
  assert.equal(res.statusCode, 200);
  assert.ok('authHalt' in res.json(), '아침에 열어도 멈춘 이유를 알 수 있어야 한다');
  assert.equal(res.json().authHalt, null);

  // Nothing halted → resume is a no-op, not an error.
  const resume = await app.inject({ method: 'POST', url: '/api/scheduler/resume' });
  assert.equal(resume.statusCode, 200);
  assert.equal(resume.json().resumed, false);
});

test('예전 영어 멈춤 이유는 한국어로 읽힌다', () => {
  assert.match(reasonForDisplay('Rate limited during stage "backend"'), /사용량 한도.*서버 담당/);
  assert.match(
    reasonForDisplay('Connection lost during stage "qa" (fetch failed: ECONNRESET)'),
    /연결이 끊겨.*테스트 담당/,
  );
  assert.match(
    reasonForDisplay('Stage "techlead" failed (error_during_execution: boom)'),
    /팀장 차례에서 오류.*boom/,
  );
  assert.equal(reasonForDisplay(null), '');
});

test('반려 사유는 리뷰 전문이 아니라 지적 사항만 남긴다', () => {
  const raw =
    '팀장이 수정을 요구했어요 — 84 테스트 통과 확인 완료. 핵심 파일 직접 판독 결과:\n\n---\n\n## 판정: 조건부 승인\n\n' +
    '84 pass / 0 fail.\n\n**지적 사항**\n1. `src/components/ChartPanel.tsx:35` — **[사소]** `fill-flat` 클래스가 정의되지 않았다.\n';
  const shown = reasonForDisplay(raw);
  assert.match(shown, /^팀장이 수정을 요구했어요 — /);
  assert.match(shown, /fill-flat 클래스가 정의되지 않았다/);
  assert.ok(!/---|##|\*\*|`/.test(shown), `마크다운이 남았다: ${shown}`);

  assert.equal(
    verdictGist('## 반려\n\n**핵심 근거**: gh repo sync는 pull 방향이라 push가 되지 않는다.\n\n### 지적 사항\n1. 다른 것'),
    'gh repo sync는 pull 방향이라 push가 되지 않는다.',
  );
});

test('작업 목록에 각 실행의 PR·멈춘 이유가 함께 온다 (작업마다 따로 묻지 않게)', async () => {
  const { createRun } = await import('../src/orchestrator/pipeline.js');
  const { resolvePreset } = await import('../src/presets/index.js');
  const { updateRunLastPauseReason, updateRunPr } = await import('../src/db/runs.js');

  const task = insertTask({ id: randomUUID(), prompt: '요약 동봉', preset: 'auto', workspacePath: initWorkspace() });
  const run = createRun({ task: '요약 동봉', preset: resolvePreset('build-fix')!, tokenBudget: 1000 });
  updateTask(task.id, { runId: run.id, status: 'failed' });
  updateRunLastPauseReason(run.id, '테스트 담당 차례에서 오류가 나서 멈췄어요');
  updateRunPr(run.id, { number: 7, url: 'https://example.invalid/pr/7', branch: 'aiteam/x' });

  const res = await app.inject({ method: 'GET', url: '/api/tasks' });
  const brief = res.json().runs[run.id];
  assert.equal(brief.prNumber, 7);
  assert.equal(brief.lastPauseReason, '테스트 담당 차례에서 오류가 나서 멈췄어요');
  assert.equal(brief.prMergedAt, null);
});
