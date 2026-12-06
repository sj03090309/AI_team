import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * M55 ①: the HTTP surface of isolated tasks — the option on create / batch /
 * patch, and the three moments a task's worktree is cleaned up: its task is
 * deleted, its PR is merged (both merge paths), and — covered with the git
 * tests — its whole folder is deleted.
 *
 * No network: global fetch is replaced, and the GitHub token is a dummy set
 * before config.js reads it.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-wt-routes-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.GITHUB_TOKEN = 'dummy-token-for-tests';
// M59-E: the merge route then pulls into the folder — from here, never from GitHub.
process.env.AITEAM_TEST_GITHUB_GIT_URL = join(dir, 'no-such-remote');

const ID = ['-c', 'user.email=t@t', '-c', 'user.name=t'];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function makeRepo(): { parent: string; repo: string } {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-wt-routes-repo-')));
  const repo = join(parent, 'proj');
  mkdirSync(repo);
  git(repo, ['init', '-q', '.']);
  git(repo, ['remote', 'add', 'origin', 'https://github.com/owner/repo.git']);
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(repo, ['add', '-A']);
  git(repo, [...ID, 'commit', '-q', '-m', 'init']);
  return { parent, repo };
}

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { insertTask, updateTask, getTask, getTaskWorktreePath, setTaskWorktreePath } = await import('../src/db/tasks.js');
const { updateRunPr, getRun } = await import('../src/db/runs.js');
const { createRun } = await import('../src/orchestrator/pipeline.js');
const { ensureTaskWorktree } = await import('../src/orchestrator/worktree.js');
const { resolvePreset } = await import('../src/presets/index.js');

const app = Fastify();
registerHttpRoutes(app);
await app.ready();

const { repo: sharedRepo } = makeRepo();

/** An isolated task that already has its worktree, as if a run had started it. */
function taskWithWorktree(repo: string, status: 'completed' | 'paused' = 'completed') {
  const task = insertTask({ id: randomUUID(), prompt: '격리 작업', preset: 'build-fix', workspacePath: repo, isolated: true });
  const wt = ensureTaskWorktree({ repoPath: repo, taskId: task.id, branch: `aiteam/t-${task.id.slice(0, 7)}` });
  assert.ok(wt.ok, wt.ok ? '' : wt.reason);
  setTaskWorktreePath(task.id, wt.path);
  updateTask(task.id, { status });
  return { task, path: wt.path };
}

test('작업을 만들 때 격리 옵션을 줄 수 있고, 안 주면 꺼져 있다', async () => {
  const on = await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: 'a', workspacePath: sharedRepo, isolated: true } });
  assert.equal(on.statusCode, 201);
  assert.equal(on.json().isolated, true);
  assert.equal(getTask(on.json().id)!.isolated, true);

  const off = await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: 'b', workspacePath: sharedRepo } });
  assert.equal(off.statusCode, 201);
  assert.equal(off.json().isolated, false);

  const bad = await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: 'c', workspacePath: sharedRepo, isolated: 'yes' } });
  assert.equal(bad.statusCode, 400);
});

test('여러 줄 한꺼번에 만들 때도 격리 옵션이 모두에게 적용된다', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/tasks/batch',
    payload: { prompts: ['하나', '둘'], workspacePath: sharedRepo, isolated: true },
  });
  assert.equal(res.statusCode, 201);
  const tasks = res.json().tasks as Array<{ isolated: boolean }>;
  assert.equal(tasks.length, 2);
  assert.ok(tasks.every((t) => t.isolated === true));
});

test('격리 옵션은 아직 시작하지 않은 일만 바꿀 수 있다', async () => {
  const task = insertTask({ id: randomUUID(), prompt: '바꿔볼 일', preset: 'build-fix', workspacePath: sharedRepo });

  const on = await app.inject({ method: 'PATCH', url: `/api/tasks/${task.id}`, payload: { isolated: true } });
  assert.equal(on.statusCode, 200);
  assert.equal(on.json().isolated, true);
  const off = await app.inject({ method: 'PATCH', url: `/api/tasks/${task.id}`, payload: { isolated: false } });
  assert.equal(off.json().isolated, false);

  for (const status of ['running', 'paused', 'completed'] as const) {
    updateTask(task.id, { status });
    const res = await app.inject({ method: 'PATCH', url: `/api/tasks/${task.id}`, payload: { isolated: true } });
    assert.equal(res.statusCode, 400, `${status} 상태에서는 바꿀 수 없다`);
    assert.equal(getTask(task.id)!.isolated, false);
  }

  // 다른 필드만 고치는 PATCH는 격리 설정을 건드리지 않는다.
  updateTask(task.id, { status: 'pending', isolated: true });
  const title = await app.inject({ method: 'PATCH', url: `/api/tasks/${task.id}`, payload: { title: '새 이름' } });
  assert.equal(title.statusCode, 200);
  assert.equal(title.json().isolated, true);
});

test('작업을 지우면 깨끗한 작업 폴더도 같이 정리된다 (가지의 커밋은 남는다)', async () => {
  const { repo } = makeRepo();
  const { task, path } = taskWithWorktree(repo);
  const branch = git(path, ['rev-parse', '--abbrev-ref', 'HEAD']);

  const res = await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}` });
  assert.equal(res.statusCode, 204);
  assert.ok(!existsSync(path), '작업 폴더가 없어졌다');
  assert.ok(git(repo, ['branch', '--list', branch]).includes(branch), '일한 결과가 담긴 가지는 남는다');
  assert.ok(existsSync(join(repo, 'README.md')));
});

test('작업을 지워도 저장하지 않은 변경이 있는 작업 폴더는 그대로 둔다', async () => {
  const { repo } = makeRepo();
  const { task, path } = taskWithWorktree(repo);
  writeFileSync(join(path, 'unsaved.txt'), '소중한 일\n');

  const res = await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}` });
  assert.equal(res.statusCode, 204, '작업 삭제 자체는 된다');
  assert.equal(getTask(task.id), undefined);
  assert.ok(existsSync(join(path, 'unsaved.txt')), '저장 안 된 일은 지키는 쪽이 이긴다');
});

test('진행 중인 작업은 지울 수 없고 작업 폴더도 그대로다', async () => {
  const { repo } = makeRepo();
  const { task, path } = taskWithWorktree(repo);
  updateTask(task.id, { status: 'running' });
  const res = await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}` });
  assert.equal(res.statusCode, 409);
  assert.ok(existsSync(path));
  assert.equal(getTaskWorktreePath(task.id), path);
});

/** Merge a run's PR through the route with GitHub faked: `alreadyMerged` picks which path it takes. */
async function mergeThroughRoute(taskId: string, alreadyMerged: boolean) {
  const task = getTask(taskId)!;
  const run = createRun({ task: task.prompt, preset: resolvePreset('build-fix')!, tokenBudget: 1000 });
  updateTask(task.id, { runId: run.id });
  updateRunPr(run.id, { number: 7, url: 'https://github.com/owner/repo/pull/7', branch: 'aiteam/x-1234567' });

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: { method?: string }) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET') return new Response(JSON.stringify({ merged: alreadyMerged }), { status: 200 });
    if (method === 'PUT') return new Response('{}', { status: 200 });
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  try {
    const res = await app.inject({ method: 'POST', url: `/api/runs/${run.id}/merge` });
    assert.equal(res.statusCode, 200);
    assert.ok(getRun(run.id)!.prMergedAt);
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('PR을 머지하면 그 작업의 깨끗한 작업 폴더가 정리된다 (직접 머지·이미 머지된 경우 둘 다)', async () => {
  const { repo } = makeRepo();
  for (const alreadyMerged of [false, true]) {
    const { task, path } = taskWithWorktree(repo);
    await mergeThroughRoute(task.id, alreadyMerged);
    assert.ok(!existsSync(path), `작업 폴더가 정리돼야 한다 (이미 머지됨=${alreadyMerged})`);
    assert.equal(getTaskWorktreePath(task.id), null);
  }
});

test('PR을 머지해도 저장하지 않은 변경이 있으면 작업 폴더는 남는다', async () => {
  const { repo } = makeRepo();
  const { task, path } = taskWithWorktree(repo);
  writeFileSync(join(path, 'unsaved.txt'), '아직 커밋 안 함\n');
  await mergeThroughRoute(task.id, false);
  assert.ok(existsSync(join(path, 'unsaved.txt')));
  assert.equal(getTaskWorktreePath(task.id), path, '남겨 뒀으니 기록도 남는다');
});

test('아직 일하고 있거나 쉬는 중인 작업의 작업 폴더는 머지 때문에 지워지지 않는다', async () => {
  const { repo } = makeRepo();
  const { task, path } = taskWithWorktree(repo, 'paused');
  await mergeThroughRoute(task.id, false);
  assert.ok(existsSync(path), '이어서 쓸 폴더다');
  assert.equal(getTaskWorktreePath(task.id), path);
});
