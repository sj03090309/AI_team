import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Task } from '@aiteam/shared';
import { git, useTestDb } from './helpers.js';

/**
 * M59-E "내 폴더에 반영", through the real routes and real git:
 * - a separate workspace's result comes into the owner's folder (fast-forward,
 *   or a merge commit when the folder's branch moved on), and is recorded as
 *   반영됨 the same way a PR merge is;
 * - an unsaved folder is never touched, a conflict is undone on the spot, an
 *   ordinary task running in the folder blocks it;
 * - an 이어서 chain on one branch comes in from its last task — or from an
 *   earlier one alone, without the later task's commits;
 * - after a GitHub merge the folder pulls (fast-forward only, clean folder only).
 */

const dir = useTestDb('aiteam-land-');
process.env.GITHUB_TOKEN = 'dummy-token-for-tests';

const ID = ['-c', 'user.email=t@t', '-c', 'user.name=t'];

function makeRepo(): string {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-land-repo-')));
  const repo = join(parent, 'proj');
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main', '.']);
  git(repo, ['config', 'user.email', 'owner@example.test']);
  git(repo, ['config', 'user.name', 'owner']);
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  writeFileSync(join(repo, '.gitignore'), '*.log\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

function commitAll(cwd: string, files: Record<string, string>, message: string): string {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), body);
  }
  git(cwd, ['add', '-A']);
  git(cwd, [...ID, 'commit', '-q', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const {
  insertTask,
  updateTask,
  getTask,
  getTaskWorktreePath,
  setTaskWorktreePath,
  setTaskWorkBranch,
  setTaskWorkHead,
  getTaskWorkHead,
} = await import('../src/db/tasks.js');
const { getRun, updateRunStatus, updateRunPr } = await import('../src/db/runs.js');
const { createRun } = await import('../src/orchestrator/pipeline.js');
const { ensureTaskWorktree } = await import('../src/orchestrator/worktree.js');
const { pullAfterRemoteMerge } = await import('../src/orchestrator/land-local.js');
const { resolvePreset } = await import('../src/presets/index.js');
const { sandboxEnabled } = await import('../src/security/sandbox.js');

const app = Fastify();
registerHttpRoutes(app);
await app.ready();

/**
 * A finished separate-workspace task, as the scheduler leaves one: its own
 * worktree on its branch with `files` committed there, the branch and the
 * finishing commit written down. With `continues`, it goes on on that task's
 * branch and takes over its worktree, the way a follow-up does.
 */
function finished(repo: string, files: Record<string, string>, continues?: Task): Task {
  const id = randomUUID();
  const task = insertTask({
    id,
    title: `작업 ${id.slice(0, 4)}`,
    prompt: `작업 ${id}`,
    preset: 'build-fix',
    workspacePath: repo,
    isolated: true,
    parentTaskId: continues?.id ?? null,
  });
  const branch = continues?.workBranch ?? `aiteam/t-${id.slice(0, 7)}`;
  const wt = ensureTaskWorktree({
    repoPath: repo,
    taskId: id,
    branch,
    existingPath: continues ? getTaskWorktreePath(continues.id) : null,
  });
  assert.ok(wt.ok, wt.ok ? '' : wt.reason);
  setTaskWorktreePath(id, wt.path);
  if (continues) setTaskWorktreePath(continues.id, null);
  const head = commitAll(wt.path, files, `[devops] ${id}`);
  setTaskWorkBranch(id, branch);
  setTaskWorkHead(id, head);
  const run = createRun({ task: task.prompt, preset: resolvePreset('build-fix')!, tokenBudget: 1000 });
  updateRunStatus(run.id, 'completed');
  return updateTask(id, { runId: run.id, status: 'completed' })!;
}

const preview = (id: string) => app.inject({ method: 'GET', url: `/api/tasks/${id}/local-merge` });
const land = (id: string) => app.inject({ method: 'POST', url: `/api/tasks/${id}/local-merge` });
const merged = (t: Task) => getRun(getTask(t.id)!.runId!)!.prMergedAt;

test('미리보기: 어느 폴더·가지에 파일 몇 개가 들어오는지 말하고, 아무것도 바꾸지 않는다', async () => {
  const repo = makeRepo();
  const head = git(repo, ['rev-parse', 'HEAD']);
  const t = finished(repo, { 'a.txt': 'A\n', 'b.txt': 'B\n' });

  const res = await preview(t.id);
  assert.equal(res.statusCode, 200);
  const p = res.json();
  assert.equal(p.folder, repo);
  assert.equal(p.targetBranch, 'main');
  assert.equal(p.sourceBranch, t.workBranch);
  assert.equal(p.fileCount, 2);
  assert.deepEqual([...p.files].sort(), ['a.txt', 'b.txt']);
  assert.equal(p.commitCount, 1);
  assert.equal(p.blockedReason, null);
  assert.equal(p.alreadyMerged, false);
  assert.equal(git(repo, ['rev-parse', 'HEAD']), head, '미리보기는 폴더를 건드리지 않는다');
});

test('폴더 가지가 그대로면 앞으로 당겨(fast-forward) 반영하고, 반영됨으로 적고, 작업 공간과 가지를 정리한다', async () => {
  const repo = makeRepo();
  const t = finished(repo, { 'feature.txt': 'new\n' });
  const wt = getTaskWorktreePath(t.id)!;
  const workHead = getTaskWorkHead(t.id);

  const res = await land(t.id);
  assert.equal(res.statusCode, 200, res.body);
  const r = res.json();
  assert.equal(r.ok, true);
  assert.equal(r.fastForward, true);
  assert.equal(r.targetBranch, 'main');
  assert.equal(r.fileCount, 1);
  assert.deepEqual(r.landedTaskIds, [t.id]);

  assert.equal(readFileSync(join(repo, 'feature.txt'), 'utf-8'), 'new\n');
  assert.equal(git(repo, ['rev-parse', 'HEAD']), workHead, '작업이 끝난 커밋까지 그대로 당겨졌다');
  assert.ok(merged(t), 'PR 병합과 같은 반영됨 기록');
  assert.ok(!existsSync(wt), '일을 마친 작업 공간은 정리');
  assert.equal(getTaskWorktreePath(t.id), null);
  assert.equal(git(repo, ['branch', '--list', t.workBranch!]), '', '다 들어간 가지는 지운다 (-d)');

  // 두 번 눌러도 같은 결과 — 이미 들어와 있다고만 답한다.
  const again = await land(t.id);
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().alreadyMerged, true);
});

test('폴더 가지가 그새 앞서 나갔으면 합치기 커밋으로 반영한다', async () => {
  const repo = makeRepo();
  const t = finished(repo, { 'feature.txt': 'new\n' });
  commitAll(repo, { 'owner.txt': 'mine\n' }, '오너가 낮에 한 일');
  const before = git(repo, ['rev-parse', 'HEAD']);

  const res = await land(t.id);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().fastForward, false);
  const parents = git(repo, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ');
  assert.equal(parents.length, 3, '부모가 둘인 합치기 커밋');
  assert.equal(parents[1], before, '오너의 커밋 위에 합쳤다');
  assert.ok(existsSync(join(repo, 'feature.txt')) && existsSync(join(repo, 'owner.txt')));
  assert.equal(git(repo, ['log', '-1', '--format=%an']), 'owner', '합치기 커밋은 오너 이름으로');
  assert.match(git(repo, ['log', '-1', '--format=%s']), /\[AI팀\] 반영/);
  assert.equal(git(repo, ['status', '--porcelain']), '');
});

test('충돌하면 바로 되돌리고(merge --abort) 겹친 파일을 알려 준다 — 폴더는 누르기 전 그대로', async () => {
  const repo = makeRepo();
  const t = finished(repo, { 'README.md': 'team version\n' });
  commitAll(repo, { 'README.md': 'owner version\n' }, '오너가 같은 줄을 고침');
  const before = git(repo, ['rev-parse', 'HEAD']);

  const res = await land(t.id);
  assert.equal(res.statusCode, 409);
  const r = res.json();
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'conflict');
  assert.deepEqual(r.conflictFiles, ['README.md']);
  assert.match(r.message, /충돌/);
  assert.match(r.message, /누르기 전 그대로/);

  assert.equal(git(repo, ['rev-parse', 'HEAD']), before);
  assert.equal(git(repo, ['status', '--porcelain']), '', '반쯤 합친 흔적이 남지 않는다');
  assert.ok(!existsSync(join(repo, '.git', 'MERGE_HEAD')));
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf-8'), 'owner version\n');
  assert.equal(merged(t), null, '반영된 걸로 적지 않는다');
  assert.ok(getTaskWorktreePath(t.id), '작업 공간도 그대로');
});

test('폴더에 저장 안 된 변경이 있으면 시작하지 않고 이유와 파일을 알려 준다 (무시되는 파일은 상관없다)', async () => {
  const repo = makeRepo();
  const t = finished(repo, { 'feature.txt': 'new\n' });
  const before = git(repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'README.md'), 'half-edited\n');
  writeFileSync(join(repo, 'draft.md'), 'untracked\n');

  const p = (await preview(t.id)).json();
  assert.match(p.blockedReason, /저장\(커밋\)하지 않은 변경이 2개/);
  assert.deepEqual([...p.dirtyFiles].sort(), ['README.md', 'draft.md']);
  assert.equal(p.fileCount, 1, '막혀 있어도 무엇이 들어올지는 보여 준다');

  const res = await land(t.id);
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().reason, 'dirty');
  assert.equal(git(repo, ['rev-parse', 'HEAD']), before);
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf-8'), 'half-edited\n', '오너의 변경은 그대로');
  assert.ok(existsSync(join(repo, 'draft.md')));
  assert.equal(merged(t), null);

  // 저장하고 나면 되고, 무시되는 파일(*.log)은 있어도 된다.
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', '오너가 저장']);
  writeFileSync(join(repo, 'server.log'), 'noise\n');
  const ok = await land(t.id);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.ok(existsSync(join(repo, 'feature.txt')));
  assert.ok(existsSync(join(repo, 'server.log')));
});

test('같은 폴더에서 일반 작업이 일하는 중이면 반영하지 않는다', async () => {
  const repo = makeRepo();
  const t = finished(repo, { 'feature.txt': 'new\n' });
  const busy = insertTask({ id: randomUUID(), prompt: '폴더에서 도는 일', preset: 'build-fix', workspacePath: repo });
  updateTask(busy.id, { status: 'running' });
  try {
    const res = await land(t.id);
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().reason, 'busy');
    assert.ok(!existsSync(join(repo, 'feature.txt')));
  } finally {
    updateTask(busy.id, { status: 'completed' });
  }
});

test('반영할 게 없거나 아직 아닌 작업은 거절한다', async () => {
  const repo = makeRepo();
  const plain = insertTask({ id: randomUUID(), prompt: '폴더에서 한 일', preset: 'build-fix', workspacePath: repo });
  const res = await land(plain.id);
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /따로 반영할 게 없어요/);

  const t = finished(repo, { 'x.txt': 'x\n' });
  updateTask(t.id, { status: 'needs-review' });
  const review = await land(t.id);
  assert.equal(review.statusCode, 409);
  assert.match(review.json().error, /받아들이거나/);

  updateTask(t.id, { status: 'completed' });
  updateRunPr(t.runId!, { number: 7, url: 'https://github.com/o/r/pull/7', branch: 'aiteam/x' });
  const withPr = await land(t.id);
  assert.equal(withPr.statusCode, 409);
  assert.match(withPr.json().error, /이대로 반영하기/);

  assert.equal((await land(randomUUID())).statusCode, 404);
});

test('이어서 작업한 마지막 작업을 반영하면 앞 작업 결과까지 함께 들어오고 둘 다 반영됨이 된다', async () => {
  const repo = makeRepo();
  const parent = finished(repo, { 'parent.txt': 'p\n' });
  const child = finished(repo, { 'child.txt': 'c\n' }, parent);
  assert.equal(child.workBranch, parent.workBranch, '같은 가지에서 이어 간다');

  const p = (await preview(child.id)).json();
  assert.equal(p.fileCount, 2);
  assert.deepEqual(p.includes.map((i: { id: string }) => i.id), [parent.id], '앞 작업이 함께 들어온다고 말한다');

  const res = await land(child.id);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual([...res.json().landedTaskIds].sort(), [child.id, parent.id].sort());
  assert.ok(existsSync(join(repo, 'parent.txt')) && existsSync(join(repo, 'child.txt')));
  assert.ok(merged(parent) && merged(child));
});

test('앞 작업만 반영하면 그 결과만 들어오고, 이어서 하는 작업의 커밋은 따라오지 않는다', async () => {
  const repo = makeRepo();
  const parent = finished(repo, { 'parent.txt': 'p\n' });
  const child = finished(repo, { 'child.txt': 'c\n' }, parent);

  const res = await land(parent.id);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().landedTaskIds, [parent.id]);
  assert.ok(existsSync(join(repo, 'parent.txt')));
  assert.ok(!existsSync(join(repo, 'child.txt')), '뒤 작업은 아직');
  assert.equal(merged(child), null);
  assert.ok(git(repo, ['branch', '--list', child.workBranch!]), '아직 안 들어간 커밋이 있는 가지는 남긴다');
  assert.ok(existsSync(getTaskWorktreePath(child.id)!), '뒤 작업의 작업 공간도 그대로');

  // 나중에 뒤 작업을 반영하면 나머지만 들어온다.
  const later = await land(child.id);
  assert.equal(later.statusCode, 200, later.body);
  assert.deepEqual(later.json().landedTaskIds, [child.id]);
  assert.ok(existsSync(join(repo, 'child.txt')));
});

// --- after a GitHub merge -------------------------------------------------------

/** A bare "GitHub" with the owner's clone of it, both on main. */
function remoteAndClone(): { remote: string; folder: string; other: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-land-remote-')));
  const remote = join(root, 'remote.git');
  git(root, ['init', '-q', '--bare', '-b', 'main', remote]);
  const seed = join(root, 'seed');
  git(root, ['clone', '-q', remote, seed]);
  git(seed, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  commitAll(seed, { 'README.md': 'hello\n' }, 'init');
  git(seed, ['push', '-q', 'origin', 'main']);
  const folder = join(root, 'folder');
  git(root, ['clone', '-q', remote, folder]);
  return { remote, folder, other: seed };
}

/** What GitHub's merge button does: a new commit on main. */
function mergeOnRemote(other: string, file: string): string {
  const sha = commitAll(other, { [file]: 'merged\n' }, `Merge pull request: ${file}`);
  git(other, ['push', '-q', 'origin', 'main']);
  return sha;
}

test('GitHub에서 합친 뒤: 깨끗하고 그 가지에 있는 폴더는 앞으로 당겨 가져온다', () => {
  const { remote, folder, other } = remoteAndClone();
  const sha = mergeOnRemote(other, 'pr.txt');
  const out = pullAfterRemoteMerge({ folder, branch: 'main', url: remote });
  assert.equal(out.pulled, true, out.message);
  assert.match(out.message, /가져왔어요/);
  assert.equal(git(folder, ['rev-parse', 'HEAD']), sha);
  assert.equal(git(folder, ['rev-parse', 'refs/remotes/origin/main']), sha, '추적 가지도 맞춰 둔다');

  const again = pullAfterRemoteMerge({ folder, branch: 'main', url: remote });
  assert.equal(again.pulled, true);
  assert.match(again.message, /이미 들어와/);
});

test('GitHub에서 합친 뒤: 저장 안 된 변경·다른 가지·갈라진 가지면 손대지 않고 이유만 말한다', () => {
  const { remote, folder, other } = remoteAndClone();
  mergeOnRemote(other, 'pr.txt');
  const before = git(folder, ['rev-parse', 'HEAD']);

  writeFileSync(join(folder, 'README.md'), 'editing\n');
  const dirty = pullAfterRemoteMerge({ folder, branch: 'main', url: remote });
  assert.equal(dirty.pulled, false);
  assert.match(dirty.message, /저장하지 않은 변경/);
  assert.equal(readFileSync(join(folder, 'README.md'), 'utf-8'), 'editing\n');
  git(folder, ['checkout', '-q', '--', 'README.md']);

  git(folder, ['checkout', '-q', '-b', 'feature']);
  const elsewhere = pullAfterRemoteMerge({ folder, branch: 'main', url: remote });
  assert.equal(elsewhere.pulled, false);
  assert.match(elsewhere.message, /「feature」 가지에 있어서/);
  git(folder, ['checkout', '-q', 'main']);

  commitAll(folder, { 'local.txt': 'only here\n' }, '오너만 가진 커밋');
  const diverged = pullAfterRemoteMerge({ folder, branch: 'main', url: remote });
  assert.equal(diverged.pulled, false);
  assert.match(diverged.message, /GitHub에 없는 커밋/);
  assert.notEqual(git(folder, ['rev-parse', 'HEAD']), before, '오너의 커밋은 그대로');
  assert.ok(!existsSync(join(folder, 'pr.txt')), '합치지 않았다');

  const broken = pullAfterRemoteMerge({ folder, branch: 'main', url: join(dir, 'missing.git'), secret: 'missing' });
  assert.equal(broken.pulled, false);
  assert.ok(!broken.message.includes('missing.git'), '비밀로 넘긴 글자는 메시지에서 가린다');
});

test('PR 병합 라우트: 합친 뒤 내 폴더로 가져오고, 같은 가지의 앞 작업도 반영됨으로 적는다', async () => {
  const { remote, folder, other } = remoteAndClone();
  git(folder, ['remote', 'set-url', 'origin', 'https://github.com/owner/repo.git']);
  process.env.AITEAM_TEST_GITHUB_GIT_URL = remote;

  const parent = finished(folder, { 'parent.txt': 'p\n' });
  const child = finished(folder, { 'child.txt': 'c\n' }, parent);
  updateRunPr(child.runId!, { number: 12, url: 'https://github.com/owner/repo/pull/12', branch: 'aiteam/pr-12' });
  const sha = mergeOnRemote(other, 'merged-pr.txt');

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: { method?: string }) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET' && /\/pulls\/12$/.test(url)) return new Response(JSON.stringify({ merged: false }), { status: 200 });
    if (method === 'GET') return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 });
    return method === 'DELETE' ? new Response(null, { status: 204 }) : new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  try {
    const res = await app.inject({ method: 'POST', url: `/api/runs/${child.runId}/merge` });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.merged, true);
    assert.equal(body.localSync.pulled, true, body.localSync.message);
  } finally {
    globalThis.fetch = realFetch;
    process.env.AITEAM_TEST_GITHUB_GIT_URL = join(dir, 'no-such-remote');
  }
  assert.equal(git(folder, ['rev-parse', 'HEAD']), sha, '내 폴더도 GitHub과 같아졌다');
  assert.ok(merged(child) && merged(parent), '앞 작업도 함께 반영됨');
  assert.equal(getTaskWorktreePath(child.id), null, '작업 공간 정리');
});

const skip = sandboxEnabled() ? false : '격리가 없는 환경';

test('Claude 설정이 바뀌는 결과는 말없이 합치지 않는다 — 시작도 하지 않고 이유를 말한다', { skip }, async () => {
  const repo = makeRepo();
  const t = finished(repo, { 'feature.txt': 'new\n', 'web/.Claude/settings.json': '{}\n' });
  const before = git(repo, ['rev-parse', 'HEAD']);

  assert.match((await preview(t.id)).json().blockedReason, /Claude·Codex 설정\(web\/\.Claude\/settings\.json\)/);
  assert.equal((await land(t.id)).statusCode, 409);
  assert.equal(git(repo, ['rev-parse', 'HEAD']), before);
  assert.equal(existsSync(join(repo, 'feature.txt')), false, '일부만 들어오지 않는다');
});

test('GitHub에서 합친 뒤: Claude 설정이 바뀌었으면 가져오지 않고 git pull을 안내한다', { skip }, () => {
  const { remote, folder, other } = remoteAndClone();
  mergeOnRemote(other, '.claude/agents/new.md');
  const before = git(folder, ['rev-parse', 'HEAD']);
  const out = pullAfterRemoteMerge({ folder, branch: 'main', url: remote });
  assert.equal(out.pulled, false, out.message);
  assert.match(out.message, /\.claude\/agents\/new\.md.*git pull/);
  assert.equal(git(folder, ['rev-parse', 'HEAD']), before);
});
