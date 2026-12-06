import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { awaitsLocalMerge } from '@aiteam/shared';

/**
 * M59-E through the real scheduler, on the fake engine (zero tokens):
 * - an ordinary task whose folder holds the owner's unsaved changes runs in
 *   its own workspace instead, never commits those changes, and says why;
 *   that holds for a run resumed after a rate limit too;
 * - a follow-up of a separate-workspace task that is not in the folder yet
 *   goes on on the same branch, in the same worktree, and 내 폴더에 반영 on it
 *   brings both results in;
 * - a follow-up of one that is already in starts fresh from the folder.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-land-sched-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_MIN_FREE_MB = '0';
process.env.AITEAM_KEEP_AWAKE = '0';
process.env.AITEAM_SCOUT = '0';
process.env.AITEAM_STUDY = '0';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function makeRepo(): string {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-land-sched-repo-')));
  const repo = join(parent, 'proj');
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main', '.']);
  git(repo, ['config', 'user.email', 'owner@example.test']);
  git(repo, ['config', 'user.name', 'owner']);
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { insertTask, getTask, listTasks, getTaskWorktreePath, getTaskWorkHead } = await import('../src/db/tasks.js');
const { getRun } = await import('../src/db/runs.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');

const app = Fastify();
registerHttpRoutes(app);
await app.ready();

const FINAL = ['completed', 'failed', 'needs-review', 'cancelled'];

async function runUntilDone(ids: string[], timeoutMs = 20_000): Promise<void> {
  startScheduler();
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (ids.every((id) => FINAL.includes(getTask(id)!.status))) return;
      await sleep(25);
    }
    assert.fail(`끝나지 않았어요: ${ids.map((id) => getTask(id)!.status).join(', ')}`);
  } finally {
    stopSchedulerForTests();
  }
}

const add = (repo: string, prompt: string, isolated = false) =>
  insertTask({ id: randomUUID(), prompt, preset: 'build-fix', workspacePath: repo, isolated });

test('폴더에 저장 안 된 변경이 있으면 따로 작업 공간에서 하고, 내 변경은 건드리지도 커밋하지도 않는다', async () => {
  const repo = makeRepo();
  const head = git(repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'README.md'), 'owner is editing\n');
  writeFileSync(join(repo, 'notes.md'), 'owner draft\n');
  const t = add(repo, '버튼 고쳐줘');

  await runUntilDone([t.id]);
  const done = getTask(t.id)!;
  assert.equal(done.status, 'completed');
  assert.equal(done.isolated, true, '따로 작업 공간 작업으로 바뀐다');
  assert.equal(done.isolatedReason, 'dirty-folder', '왜 그랬는지 남긴다');
  assert.ok(done.workBranch?.startsWith('aiteam/'));

  // 내 폴더: 커밋도, 내용도 그대로.
  assert.equal(git(repo, ['rev-parse', 'HEAD']), head);
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf-8'), 'owner is editing\n');
  assert.equal(readFileSync(join(repo, 'notes.md'), 'utf-8'), 'owner draft\n');
  assert.ok(!existsSync(join(repo, 'devops.txt')), '팀의 결과는 내 폴더에 바로 들어오지 않는다');
  // 내 변경이 어느 가지의 커밋에도 들어가지 않았다.
  assert.equal(git(repo, ['log', '--all', '--format=%s']).includes('baseline'), false);
  assert.throws(() =>
    execFileSync('git', ['cat-file', '-e', `${done.workBranch}:notes.md`], { cwd: repo, stdio: 'ignore' }),
  );

  // 팀의 결과는 작업 가지에, 끝난 커밋도 적혀 있다.
  const wt = getTaskWorktreePath(t.id)!;
  assert.ok(existsSync(join(wt, 'devops.txt')));
  assert.equal(getTaskWorkHead(t.id), git(repo, ['rev-parse', done.workBranch!]));
  const run = getRun(done.runId!)!;
  assert.ok(awaitsLocalMerge(done, run, listTasks()), '내 폴더에 반영을 기다린다');

  // 저장 안 한 변경이 있는 동안은 반영도 하지 않는다 — 저장하고 나면 된다.
  const blocked = await app.inject({ method: 'POST', url: `/api/tasks/${t.id}/local-merge` });
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.json().reason, 'dirty');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', '오너가 저장']);
  const landed = await app.inject({ method: 'POST', url: `/api/tasks/${t.id}/local-merge` });
  assert.equal(landed.statusCode, 200, landed.body);
  assert.ok(existsSync(join(repo, 'devops.txt')));
  assert.ok(getRun(done.runId!)!.prMergedAt);
});

test('깨끗한 폴더의 일반 작업은 예전처럼 폴더에서 바로 한다', async () => {
  const repo = makeRepo();
  const t = add(repo, '깨끗한 폴더');
  await runUntilDone([t.id]);
  const done = getTask(t.id)!;
  assert.equal(done.isolated, false);
  assert.equal(done.workBranch, null);
  assert.equal(done.isolatedReason, null);
  assert.ok(existsSync(join(repo, 'devops.txt')));
});

test('사용량 한도로 멈췄다가 이어 할 때 폴더가 더러워져 있으면, 지금까지 한 커밋 위에서 따로 작업 공간으로 옮겨 이어 한다', async () => {
  const repo = makeRepo();
  process.env.AITEAM_TEST_RL_STAGE = 'devops';
  process.env.AITEAM_TEST_RL_RESET_SECS = '2'; // at least a second paused: time to edit the folder
  try {
    const t = add(repo, '멈췄다 이어 하기');
    startScheduler();
    try {
      const deadline = Date.now() + 15_000;
      while (getTask(t.id)!.status !== 'paused' && Date.now() < deadline) await sleep(5);
      assert.equal(getTask(t.id)!.status, 'paused');
      // 쉬는 동안 오너가 폴더에서 일을 시작했다.
      writeFileSync(join(repo, 'owner.md'), 'typing…\n');
      while (!FINAL.includes(getTask(t.id)!.status) && Date.now() < deadline) await sleep(25);
    } finally {
      stopSchedulerForTests();
    }
    const done = getTask(t.id)!;
    assert.equal(done.status, 'completed');
    assert.equal(done.isolatedReason, 'dirty-folder');
    const wt = getTaskWorktreePath(t.id)!;
    assert.ok(existsSync(join(wt, 'pm.txt')), '멈추기 전 단계의 커밋 위에서 이어 했다');
    assert.ok(existsSync(join(wt, 'devops.txt')));
    assert.ok(!existsSync(join(repo, 'devops.txt')), '이어 한 단계는 내 폴더가 아닌 곳에서');
    assert.equal(readFileSync(join(repo, 'owner.md'), 'utf-8'), 'typing…\n');
    assert.match(git(repo, ['status', '--porcelain']), /owner\.md/, '오너 파일은 여전히 저장 안 된 채로');
  } finally {
    delete process.env.AITEAM_TEST_RL_STAGE;
    delete process.env.AITEAM_TEST_RL_RESET_SECS;
  }
});

test('반영 전인 따로 작업 공간 작업을 이어서 시키면 같은 가지·같은 작업 공간에서 이어 가고, 마지막 것을 반영하면 둘 다 들어온다', async () => {
  const repo = makeRepo();
  const parent = add(repo, '로그인 화면 만들어줘', true);
  await runUntilDone([parent.id]);
  const p = getTask(parent.id)!;
  assert.equal(p.status, 'completed');
  const parentPath = getTaskWorktreePath(parent.id)!;
  const parentHead = getTaskWorkHead(parent.id)!;

  const res = await app.inject({
    method: 'POST',
    url: `/api/tasks/${parent.id}/follow-up`,
    payload: { prompt: '비밀번호 찾기도 넣어줘' },
  });
  assert.equal(res.statusCode, 201, res.body);
  const queued = res.json();
  assert.equal(queued.isolated, true, '따로 작업 공간 설정을 물려받는다');
  assert.equal(queued.workBranch, p.workBranch, '앞 작업의 가지에서 이어 간다');
  assert.equal(queued.isolatedReason, 'parent');
  assert.equal(awaitsLocalMerge(p, getRun(p.runId!), listTasks()), false, '앞 작업은 이어서 하는 작업에서 함께 반영된다');

  await runUntilDone([queued.id]);
  const c = getTask(queued.id)!;
  assert.equal(c.status, 'completed');
  assert.equal(getTaskWorktreePath(c.id), parentPath, '남아 있던 작업 공간을 이어 쓴다');
  assert.equal(getTaskWorktreePath(parent.id), null, '작업 공간의 주인이 뒤 작업으로 넘어간다');
  const childHead = getTaskWorkHead(c.id)!;
  execFileSync('git', ['merge-base', '--is-ancestor', parentHead, childHead], { cwd: repo });
  assert.ok(awaitsLocalMerge(c, getRun(c.runId!), listTasks()));

  const land = await app.inject({ method: 'POST', url: `/api/tasks/${c.id}/local-merge` });
  assert.equal(land.statusCode, 200, land.body);
  assert.deepEqual([...land.json().landedTaskIds].sort(), [c.id, parent.id].sort());
  assert.equal(git(repo, ['rev-parse', 'HEAD']), childHead);
  assert.ok(getRun(p.runId!)!.prMergedAt && getRun(c.runId!)!.prMergedAt);
  assert.ok(!existsSync(parentPath), '다 반영하면 작업 공간 정리');
});

test('이미 내 폴더에 반영한 작업을 이어서 시키면 새 가지로 내 폴더에서 새로 시작한다', async () => {
  const repo = makeRepo();
  const parent = add(repo, '목록 화면', true);
  await runUntilDone([parent.id]);
  const land = await app.inject({ method: 'POST', url: `/api/tasks/${parent.id}/local-merge` });
  assert.equal(land.statusCode, 200, land.body);
  const p = getTask(parent.id)!;

  const res = await app.inject({ method: 'POST', url: `/api/tasks/${parent.id}/follow-up`, payload: { prompt: '정렬도' } });
  assert.equal(res.statusCode, 201, res.body);
  const queued = res.json();
  assert.equal(queued.isolated, true);
  assert.equal(queued.workBranch, null, '이어 갈 가지가 없다');
  assert.equal(queued.isolatedReason, null);

  const folderHead = git(repo, ['rev-parse', 'HEAD']);
  await runUntilDone([queued.id]);
  const c = getTask(queued.id)!;
  assert.equal(c.status, 'completed');
  assert.ok(c.workBranch && c.workBranch !== p.workBranch, '자기 가지');
  execFileSync('git', ['merge-base', '--is-ancestor', folderHead, c.workBranch!], { cwd: repo });
});

test('따로 작업 공간 작업도 단계 되돌리기가 된다 — 작업 공간 안에서 되돌리고, 반영할 커밋도 따라 바뀐다', async () => {
  const repo = makeRepo();
  const folderHead = git(repo, ['rev-parse', 'HEAD']);
  const t = add(repo, '되돌려 볼 작업', true);
  await runUntilDone([t.id]);
  const done = getTask(t.id)!;
  const wt = getTaskWorktreePath(t.id)!;
  assert.ok(existsSync(join(wt, 'devops.txt')));

  const body = (await app.inject({ method: 'GET', url: `/api/runs/${done.runId}/stages` })).json();
  const list = (body.stages ?? body) as Array<{ stage: string; canRollbackTo: boolean }>;
  assert.ok(list.find((s) => s.stage === 'pm')?.canRollbackTo, '작업 공간의 커밋을 보고 되돌릴 수 있다고 한다');

  const res = await app.inject({ method: 'POST', url: `/api/runs/${done.runId}/rollback`, payload: { toStage: 'pm' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(!existsSync(join(wt, 'devops.txt')), '작업 공간에서 되돌렸다');
  assert.equal(getTaskWorkHead(t.id), git(wt, ['rev-parse', 'HEAD']), '반영할 커밋 = 되돌린 뒤의 끝');
  assert.equal(git(repo, ['rev-parse', 'HEAD']), folderHead, '내 폴더는 그대로');
});
