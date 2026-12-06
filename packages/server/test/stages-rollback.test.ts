import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * M55-⑦: the stage list and the rollback, on throwaway git repositories. The
 * fake engine writes one file per stage and the pipeline commits each, so a run
 * leaves exactly the history a real one does: pm -> devops -> techlead.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-rollback-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
// Big enough that the tech lead's session really runs (and commits) instead of
// being auto-approved for a tiny diff.
process.env.AITEAM_TEST_BIG_DIFF = '1';

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { stageCommitMessage } = await import('../src/orchestrator/stage-log.js');
const { getDb } = await import('../src/db/index.js');
const { getRun, markRunPrMerged, updateRunStatus } = await import('../src/db/runs.js');
const { insertTask, getTask, updateTask } = await import('../src/db/tasks.js');
const { listArtifactsByRun } = await import('../src/db/artifacts.js');
const { resolvePreset } = await import('../src/presets/index.js');

const app = Fastify();
registerHttpRoutes(app);
await app.ready();

const preset = resolvePreset('build-fix')!; // pm -> devops -> techlead

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-rollback-ws-'));
  git(cwd, 'init', '-q', '.');
  git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  return cwd;
}

/** Somebody else's commit, made after the run — not the pipeline's. */
function commitByOwner(cwd: string, file: string, text: string): string {
  writeFileSync(join(cwd, file), text);
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.email=o@o', '-c', 'user.name=owner', 'commit', '-q', '-m', `owner edit ${file}`);
  return git(cwd, 'rev-parse', 'HEAD');
}

async function finishedRun(prompt: string) {
  const workspacePath = initWorkspace();
  const run = createRun({ task: prompt, preset, tokenBudget: 200_000 });
  const task = insertTask({ id: randomUUID(), prompt, preset: 'build-fix', workspacePath });
  updateTask(task.id, { runId: run.id, status: 'running' });
  const result = await runPipeline({ runId: run.id, task: prompt, preset, workspacePath });
  assert.equal(result.status, 'completed');
  updateTask(task.id, { status: 'completed' });
  return { ws: workspacePath, run, task };
}

type Stage = {
  stage: string;
  role: string;
  status: string;
  startedAt: string | null;
  endedAt: string | null;
  commitSha: string | null;
  canRollbackTo: boolean;
};
const getStages = async (runId: string) =>
  (await app.inject({ method: 'GET', url: `/api/runs/${runId}/stages` })).json().stages as Stage[];
const rollback = (runId: string, toStage: unknown) =>
  app.inject({ method: 'POST', url: `/api/runs/${runId}/rollback`, payload: { toStage } });

test('단계 목록: 파이프라인 순서대로, 상태·시각·커밋·되돌리기 가능 여부가 들어 있다', async () => {
  const { ws, run } = await finishedRun('단계 목록 테스트');
  const stages = await getStages(run.id);

  assert.deepEqual(stages.map((s) => s.stage), ['pm', 'devops', 'techlead']);
  assert.deepEqual(stages.map((s) => s.role), ['pm', 'devops', 'techlead']);
  assert.ok(stages.every((s) => s.status === 'completed'));
  for (const s of stages) {
    assert.ok(s.startedAt && s.endedAt, `${s.stage}의 시각`);
    assert.ok(new Date(s.startedAt!) <= new Date(s.endedAt!));
    // 기록된 커밋이 실제 git 기록과 같다.
    const subject = git(ws, 'log', '-1', '--format=%s', s.commitSha!);
    assert.match(subject, new RegExp(`^\\[${s.stage}\\] `));
  }
  // 되돌릴 수 있는 곳 = 뒤 단계가 커밋을 남긴 단계. 마지막 단계는 뒤가 없다.
  assert.deepEqual(stages.map((s) => s.canRollbackTo), [true, true, false]);

  assert.equal((await app.inject({ method: 'GET', url: '/api/runs/없는-실행/stages' })).statusCode, 404);
});

test('진행 중인 실행의 단계 목록: 끝난 단계·돌고 있는 단계·아직인 단계, 되돌리기는 모두 불가', async () => {
  const { run } = await finishedRun('진행 중 목록');
  // 도중의 모습을 흉내 낸다: techlead가 아직이고 지금 devops 차례.
  getDb().prepare("DELETE FROM artifacts WHERE run_id = ? AND type IN ('diff', 'review')").run(run.id);
  getDb().prepare("UPDATE stage_times SET ended_at = NULL WHERE run_id = ? AND stage = 'devops'").run(run.id);
  getDb().prepare("UPDATE stage_times SET started_at = NULL, ended_at = NULL WHERE run_id = ? AND stage = 'techlead'").run(run.id);
  updateRunStatus(run.id, 'running');
  getDb().prepare("UPDATE runs SET current_stage = 'devops' WHERE id = ?").run(run.id);

  const stages = await getStages(run.id);
  assert.deepEqual(stages.map((s) => s.status), ['completed', 'running', 'pending']);
  assert.equal(stages[1].endedAt, null);
  assert.equal(stages[2].startedAt, null);
  assert.ok(stages.every((s) => s.canRollbackTo === false), '돌고 있는 동안은 되돌릴 수 없다');
});

test('되돌리기: 뒤 단계의 커밋을 최신부터 revert 한다 — 기록은 지우지 않고, 작업은 "봐주세요"가 된다', async () => {
  const { ws, run, task } = await finishedRun('롤백 기본');
  const before = git(ws, 'rev-parse', 'HEAD');
  const stages = await getStages(run.id);
  const [pm, devops, techlead] = stages.map((s) => s.commitSha!);

  const res = await rollback(run.id, 'pm');
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as { reverted: string[]; head: string };
  assert.deepEqual(body.reverted, [techlead, devops], '최신부터');
  assert.equal(body.head, git(ws, 'rev-parse', 'HEAD'));

  assert.ok(existsSync(join(ws, 'pm.txt')), '기획 단계의 결과는 남는다');
  assert.ok(!existsSync(join(ws, 'devops.txt')) && !existsSync(join(ws, 'techlead.txt')), '뒤 단계의 결과는 사라졌다');
  // 새 커밋으로 되돌렸다: 원래 기록은 그대로 조상이다. 되감기·강제 없음.
  git(ws, 'merge-base', '--is-ancestor', before, 'HEAD');
  for (const sha of [pm, devops, techlead]) git(ws, 'merge-base', '--is-ancestor', sha, 'HEAD');
  assert.deepEqual(
    git(ws, 'log', '-2', '--format=%s').split('\n').every((s) => s.startsWith('Revert ')),
    true,
  );

  assert.equal(getTask(task.id)!.status, 'needs-review');
  assert.match(getRun(run.id)!.lastPauseReason ?? '', /되돌렸어요/);

  const after = await getStages(run.id);
  assert.deepEqual(after.map((s) => s.status), ['completed', 'pending', 'pending'], '되돌린 단계는 다시 할 일이다');
  assert.ok(after.every((s) => !s.canRollbackTo), '이미 되돌린 것을 또 되돌리지 않는다');

  // 같은 요청을 한 번 더: 두 번 revert 하지 않고 거절한다.
  const headNow = git(ws, 'rev-parse', 'HEAD');
  assert.equal((await rollback(run.id, 'pm')).statusCode, 409);
  assert.equal(git(ws, 'rev-parse', 'HEAD'), headNow);
});

test('되돌린 뒤 다시 시도하면 되돌린 단계가 정말 다시 돈다', async () => {
  const { ws, run, task } = await finishedRun('롤백 뒤 재시도');
  assert.equal((await rollback(run.id, 'pm')).statusCode, 200);
  assert.ok(!existsSync(join(ws, 'devops.txt')));

  const retry = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/retry` });
  assert.equal(retry.statusCode, 200, retry.body);
  // 스케줄러가 하는 일: 'paused' + runId 가 남은 작업을 같은 실행으로 재개한다.
  const result = await runPipeline({ runId: run.id, task: '롤백 뒤 재시도', preset, workspacePath: ws });
  assert.equal(result.status, 'completed');
  assert.ok(existsSync(join(ws, 'devops.txt')) && existsSync(join(ws, 'techlead.txt')), '뒤 단계가 다시 만들어졌다');
  assert.deepEqual(
    listArtifactsByRun(run.id).map((a) => a.type).sort(),
    ['diff', 'plan', 'review'],
  );

  const stages = await getStages(run.id);
  assert.ok(stages.every((s) => s.status === 'completed'));
  // 새로 만든 커밋만 "살아 있는" 것으로 센다 — 되돌려진 옛 커밋은 세지 않는다.
  assert.deepEqual(stages.map((s) => s.canRollbackTo), [true, true, false]);
});

test('작업 폴더에 저장 안 된 변경이 있으면 거절하고 아무것도 건드리지 않는다', async () => {
  const { ws, run, task } = await finishedRun('더러운 폴더');
  writeFileSync(join(ws, 'scratch.txt'), '쓰던 파일');
  const head = git(ws, 'rev-parse', 'HEAD');

  const res = await rollback(run.id, 'pm');
  assert.equal(res.statusCode, 409);
  assert.match(res.json().error, /저장하지 않은 변경/);
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head, '커밋이 늘지 않았다');
  assert.ok(existsSync(join(ws, 'devops.txt')) && existsSync(join(ws, 'scratch.txt')));
  assert.equal(getTask(task.id)!.status, 'completed');
});

test('이미 머지한 PR의 작업은 되돌리지 않는다', async () => {
  const { ws, run } = await finishedRun('머지된 작업');
  markRunPrMerged(run.id);
  const head = git(ws, 'rev-parse', 'HEAD');

  assert.ok((await getStages(run.id)).every((s) => !s.canRollbackTo));
  const res = await rollback(run.id, 'pm');
  assert.equal(res.statusCode, 409);
  assert.match(res.json().error, /머지/);
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head);
});

test('돌고 있거나 대기열에 있는 실행은 되돌리지 않는다', async () => {
  for (const status of ['running', 'queued'] as const) {
    const { ws, run } = await finishedRun(`진행 중 ${status}`);
    updateRunStatus(run.id, status);
    const head = git(ws, 'rev-parse', 'HEAD');
    const res = await rollback(run.id, 'pm');
    assert.equal(res.statusCode, 409, status);
    assert.match(res.json().error, /진행 중/);
    assert.equal(git(ws, 'rev-parse', 'HEAD'), head);
  }
});

test('같은 폴더에서 다른 작업이 돌고 있으면 되돌리지 않는다', async () => {
  const { ws, run } = await finishedRun('폴더를 같이 쓰는 작업');
  const other = insertTask({ id: randomUUID(), prompt: '지금 도는 다른 작업', preset: 'build-fix', workspacePath: ws });
  updateTask(other.id, { status: 'running' });
  const head = git(ws, 'rev-parse', 'HEAD');

  assert.ok((await getStages(run.id)).every((s) => !s.canRollbackTo));
  const res = await rollback(run.id, 'pm');
  assert.equal(res.statusCode, 409);
  assert.match(res.json().error, /같은 폴더에서 다른 작업/);
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head);

  updateTask(other.id, { status: 'completed' });
  assert.equal((await rollback(run.id, 'pm')).statusCode, 200, '그 작업이 끝나면 된다');
});

test('모르는 단계·빠진 값·없는 실행은 거절한다', async () => {
  const { run } = await finishedRun('입력 검사');
  assert.equal((await rollback(run.id, 'backend')).statusCode, 400);
  assert.equal((await rollback(run.id, '')).statusCode, 400);
  assert.equal((await rollback(run.id, undefined)).statusCode, 400);
  assert.equal((await rollback(run.id, 'techlead')).statusCode, 409, '마지막 단계 뒤에는 되돌릴 게 없다');
  assert.equal((await rollback('없는-실행', 'pm')).statusCode, 404);
});

test('revert가 충돌하면 revert --abort 하고 거절한다 — 폴더는 깨끗하고 아무것도 바뀌지 않는다', async () => {
  const { ws, run, task } = await finishedRun('충돌 테스트');
  // 오너가 techlead가 만든 파일을 그 뒤에 고쳤다: 가장 먼저 되돌릴 커밋이 충돌한다.
  const head = commitByOwner(ws, 'techlead.txt', '오너가 고친 내용\n');

  const res = await rollback(run.id, 'pm');
  assert.equal(res.statusCode, 409);
  assert.match(res.json().error, /충돌/);
  assert.match(res.json().error, /아무것도 바꾸지 않고/);
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head);
  assert.equal(git(ws, 'status', '--porcelain'), '', 'revert가 반쯤 열린 채로 남지 않았다');
  assert.throws(() => git(ws, 'rev-parse', '-q', '--verify', 'REVERT_HEAD'), '진행 중인 revert가 없다');
  assert.equal(getTask(task.id)!.status, 'completed', '바뀐 게 없으니 작업 상태도 그대로');
  assert.equal(existsSync(join(ws, 'devops.txt')), true);
});

test('중간에 충돌하면 거기서 멈추고, 이미 되돌린 개수를 알리고, 작업을 "봐주세요"로 둔다', async () => {
  const { ws, run, task } = await finishedRun('중간 충돌');
  const stages = await getStages(run.id);
  // 오너가 devops 파일을 고쳤다: techlead 되돌리기는 되고 devops 되돌리기에서 충돌.
  const head = commitByOwner(ws, 'devops.txt', '오너가 고친 내용\n');

  const res = await rollback(run.id, 'pm');
  assert.equal(res.statusCode, 409);
  assert.match(res.json().error, /앞의 1개는 이미 되돌렸고/);
  assert.equal(git(ws, 'status', '--porcelain'), '', '충돌난 revert는 취소됐다');
  assert.equal(git(ws, 'rev-list', '--count', `${head}..HEAD`), '1', '되돌린 커밋은 정확히 1개');
  assert.ok(!existsSync(join(ws, 'techlead.txt')));
  assert.equal(git(ws, 'show', 'HEAD:devops.txt'), '오너가 고친 내용');
  assert.equal(getTask(task.id)!.status, 'needs-review', '폴더가 바뀌었으니 오너가 보도록');
  // 되돌린 techlead 커밋은 다시 세지 않는다.
  const after = await getStages(run.id);
  assert.equal(after[1].commitSha, stages[1].commitSha);
});

test('M55 이전에 만든 실행: 기록이 없어도 커밋 메시지로 찾아서 단계 목록과 되돌리기가 된다', async () => {
  const { ws, run } = await finishedRun('옛 실행');
  getDb().prepare('DELETE FROM run_commits WHERE run_id = ?').run(run.id);

  const stages = await getStages(run.id);
  assert.ok(stages.every((s) => s.commitSha !== null), '메시지 패턴으로 커밋을 찾았다');
  assert.deepEqual(stages.map((s) => s.canRollbackTo), [true, true, false]);

  const res = await rollback(run.id, 'devops');
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().reverted.length, 1);
  assert.ok(existsSync(join(ws, 'devops.txt')) && !existsSync(join(ws, 'techlead.txt')));
});

test('한도에 걸려 중간에 남긴 [wip] 커밋도 같이 되돌린다', async () => {
  const workspacePath = initWorkspace();
  const prompt = 'wip 커밋 되돌리기';
  const run = createRun({ task: prompt, preset, tokenBudget: 200_000 });
  const task = insertTask({ id: randomUUID(), prompt, preset: 'build-fix', workspacePath });
  updateTask(task.id, { runId: run.id, status: 'running' });
  const args = { runId: run.id, task: prompt, preset, workspacePath };

  process.env.AITEAM_TEST_RL_STAGE = 'devops';
  try {
    assert.equal((await runPipeline(args)).status, 'paused');
  } finally {
    delete process.env.AITEAM_TEST_RL_STAGE;
  }
  assert.equal((await runPipeline(args)).status, 'completed');
  updateTask(task.id, { status: 'completed' });
  assert.match(git(workspacePath, 'log', '--format=%s'), /\[wip\] devops/, '중간 커밋이 실제로 있다');
  assert.ok(existsSync(join(workspacePath, '.faketest-rl-devops')));

  const res = await rollback(run.id, 'pm');
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().reverted.length, 3, 'techlead, devops, 그리고 중간에 남긴 [wip]');
  assert.ok(!existsSync(join(workspacePath, '.faketest-rl-devops')), '[wip] 커밋의 변경도 사라졌다');
  assert.ok(existsSync(join(workspacePath, 'pm.txt')));
  assert.equal(git(workspacePath, 'status', '--porcelain'), '');
});

test('단계 커밋 제목은 주인이 쓴 말 — 이어서 작업의 앞 맥락("## 이어서 하는 작업입니다")이 제목이 되지 않는다 (M59)', async () => {
  const request = '곱하기 함수도 추가해줘';
  const prompt = `## 이어서 하는 작업입니다\n이전 작업 설명\n\n## 이번에 추가로 해야 할 일\n${request}`;
  const workspacePath = initWorkspace();
  const run = createRun({ task: prompt, preset, tokenBudget: 200_000 });
  const result = await runPipeline({ runId: run.id, task: prompt, request, preset, workspacePath });
  assert.equal(result.status, 'completed');
  const subjects = git(workspacePath, 'log', '--format=%s').split('\n').filter((s) => /^\[(pm|devops|techlead)\] /.test(s));
  assert.ok(subjects.length > 0);
  for (const s of subjects) assert.match(s, new RegExp(`^\\[\\w+\\] ${request}$`));
});

test('단계 커밋 메시지: 제목은 첫 줄만, 여러 줄 요청은 통째로 본문에 — 긴 첫 줄은 자르고 "## "는 뺀다 (M59)', () => {
  assert.equal(stageCommitMessage('backend', '버튼 색 바꿔줘'), '[backend] 버튼 색 바꿔줘');
  assert.equal(stageCommitMessage('backend', '  버튼 색 바꿔줘\n'), '[backend] 버튼 색 바꿔줘');

  const many = '사진 속 코드명을 파일에 적어 주세요.\n1. 먼저 물어보세요.\n2. 첫 줄에 적으세요.';
  assert.equal(
    stageCommitMessage('backend', many),
    `[backend] 사진 속 코드명을 파일에 적어 주세요.\n\n${many}`,
  );

  assert.equal(stageCommitMessage('pm', '## 목표\n로그인 화면'), '[pm] 목표\n\n## 목표\n로그인 화면');
  assert.equal(stageCommitMessage('pm', '\n\n첫 줄은 빈 줄 다음\n둘째'), '[pm] 첫 줄은 빈 줄 다음\n\n첫 줄은 빈 줄 다음\n둘째');

  const long = '가'.repeat(150);
  const msg = stageCommitMessage('qa', long);
  const subject = msg.split('\n')[0];
  assert.equal(subject, `[qa] ${'가'.repeat(99)}…`);
  assert.ok(msg.endsWith(`\n\n${long}`), '잘린 첫 줄은 본문에 온전히 남는다');
});

test('여러 줄로 맡긴 작업: git 제목은 첫 줄, 나머지는 본문으로 남는다 (M59)', async () => {
  const prompt = '코드명을 파일에 적어 주세요.\n1. 결과 파일 이름은 codename.txt\n2. 테스트는 계속 통과';
  const workspacePath = initWorkspace();
  const run = createRun({ task: prompt, preset, tokenBudget: 200_000 });
  const result = await runPipeline({ runId: run.id, task: prompt, preset, workspacePath });
  assert.equal(result.status, 'completed');
  const shas = git(workspacePath, 'log', '--format=%H %s').split('\n').filter((l) => / \[(pm|devops|techlead)\] /.test(l));
  assert.ok(shas.length > 0);
  for (const line of shas) {
    const sha = line.split(' ')[0];
    assert.match(git(workspacePath, 'log', '-1', '--format=%s', sha), /^\[\w+\] 코드명을 파일에 적어 주세요\.$/);
    assert.match(git(workspacePath, 'log', '-1', '--format=%b', sha), /1\. 결과 파일 이름은 codename\.txt\n2\. 테스트는 계속 통과/);
  }
});
