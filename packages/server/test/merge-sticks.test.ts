import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * M34: 반영한 건 반영한 걸로 남아야 한다.
 *
 * 실제로 겪은 버그다. "이대로 반영하기"를 누르면 완료됐다고 뜨는데, 새로고침하면
 * 버튼이 다시 살아났다. 머지 라우트가 GitHub에는 반영해놓고 그 사실을 **어디에도
 * 적지 않아서**, 화면을 다시 그릴 때마다 아직 안 올린 PR로 보였던 것이다.
 *
 * 같은 데이터를 세 곳이 본다 — 큐의 버튼, 브리핑의 "올리면 끝", 비서의 올리기
 * 제안. 그래서 한 곳만 고치면 나머지 둘에서 같은 버그가 계속 산다. 이 파일은
 * 그 셋을 한꺼번에 잡아둔다.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-merge-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.GITHUB_TOKEN = 'fake-token-for-tests';

const { insertRun, updateRunPr, markRunPrMerged, getRun } = await import('../src/db/runs.js');
const { insertTask, updateTask } = await import('../src/db/tasks.js');
const { buildBriefing } = await import('../src/briefing/index.js');
const { parseActions, validateActions } = await import('../src/assistant/index.js');

function landedTask(prNumber: number) {
  const run = insertRun({
    id: randomUUID(),
    task: '반영 대기 중인 작업',
    preset: 'feature-dev',
    tokenBudget: 1000,
    costBudgetUsd: 1,
  });
  updateRunPr(run.id, {
    number: prNumber,
    url: `https://example.test/pr/${prNumber}`,
    branch: `ai/x-${prNumber}`,
  });
  const task = insertTask({
    id: randomUUID(),
    prompt: `작업 ${prNumber}`,
    preset: 'feature-dev',
    workspacePath: '/tmp/merge-proj',
  });
  updateTask(task.id, { status: 'completed', runId: run.id });
  return { run, task };
}

test('반영하면 그 사실이 실행 기록에 남는다 (새로고침해도 유지)', () => {
  const { run } = landedTask(101);
  assert.equal(getRun(run.id)?.prMergedAt, null, '아직 안 올렸다');

  markRunPrMerged(run.id);

  // 새로고침 = 서버에 다시 물어보기. 그때도 반영된 상태여야 한다.
  const after = getRun(run.id);
  assert.ok(after?.prMergedAt, '반영 시각이 남아야 한다');
  assert.equal(after.prNumber, 101, 'PR 번호는 지우지 않는다 — 링크는 살아 있어야 한다');
  assert.equal(after.prUrl, 'https://example.test/pr/101');
});

test('반영한 작업은 브리핑의 "올리면 끝"에서 사라진다', () => {
  const { run, task } = landedTask(102);

  const before = buildBriefing(null).needsYou.readyToMerge;
  assert.ok(
    before.some((i) => i.taskId === task.id),
    '아직 안 올렸으면 브리핑이 알려줘야 한다',
  );

  markRunPrMerged(run.id);

  const after = buildBriefing(null).needsYou.readyToMerge;
  assert.ok(
    !after.some((i) => i.taskId === task.id),
    '올린 뒤에도 브리핑이 계속 올리라고 하면 안 된다',
  );
});

test('반영한 작업은 비서도 더 이상 올리기를 제안하지 않는다', () => {
  const { run, task } = landedTask(103);

  const proposal = parseActions(`- [실행] PR 올리기 :: ${task.id}`).actions;
  assert.equal(validateActions(proposal).length, 1, '안 올렸으면 제안할 수 있다');

  markRunPrMerged(run.id);

  assert.equal(
    validateActions(proposal).length,
    0,
    '이미 한 일을 다시 시키는 버튼은 만들면 안 된다',
  );
});

test('새 PR이 열리면 반영 표시는 초기화된다', () => {
  // 후속 작업이 같은 실행에 새 PR을 열 수 있다. 이전 머지 기록이 남아 있으면
  // 새 PR이 이미 반영된 것처럼 보여서 영영 올릴 수 없게 된다.
  const { run } = landedTask(104);
  markRunPrMerged(run.id);
  assert.ok(getRun(run.id)?.prMergedAt);

  updateRunPr(run.id, {
    number: 105,
    url: 'https://example.test/pr/105',
    branch: 'ai/next',
  });

  assert.equal(getRun(run.id)?.prMergedAt, null, '새 PR은 아직 안 올린 상태여야 한다');
  assert.equal(getRun(run.id)?.prNumber, 105);
});
