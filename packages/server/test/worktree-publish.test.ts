import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * M55 ①: an isolated task publishes exactly like an ordinary one — the branch
 * is pushed from its worktree and a PR is opened — and the push carries the
 * task's own commits, not whatever the owner's checkout happens to be on.
 *
 * Nothing leaves the machine: the push goes to a local bare repository (git is
 * told to rewrite the GitHub URL to it) and the two GitHub API calls are faked.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-wt-publish-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.GITHUB_TOKEN = 'dummy-token-for-tests';
process.env.AITEAM_MIN_FREE_MB = '0';
process.env.AITEAM_KEEP_AWAKE = '0';

const ID = ['-c', 'user.email=t@t', '-c', 'user.name=t'];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

const parent = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-wt-publish-repo-')));
const repo = join(parent, 'proj');
const bare = join(parent, 'remote.git');
mkdirSync(repo);
mkdirSync(bare);
git(bare, ['init', '-q', '--bare', '.']);
git(repo, ['init', '-q', '.']);
git(repo, ['remote', 'add', 'origin', 'https://github.com/owner/repo.git']);
writeFileSync(join(repo, 'README.md'), 'hello\n');
git(repo, ['add', '-A']);
git(repo, [...ID, 'commit', '-q', '-m', 'init']);
const mainHead = git(repo, ['rev-parse', 'HEAD']);

// git ≥ 2.31: config through the environment, inherited by every git the server starts.
process.env.GIT_CONFIG_COUNT = '1';
process.env.GIT_CONFIG_KEY_0 = `url.${bare}.insteadOf`;
process.env.GIT_CONFIG_VALUE_0 = 'https://x-access-token:dummy-token-for-tests@github.com/owner/repo.git';

const { insertTask, getTask, getTaskWorktreePath } = await import('../src/db/tasks.js');
const { getRun } = await import('../src/db/runs.js');
const { publishRun } = await import('../src/orchestrator/pipeline.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');

test('격리 작업도 작업 폴더에서 가지를 올리고 PR을 만든다', async () => {
  const apiCalls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: { method?: string }) => {
    const method = init?.method ?? 'GET';
    apiCalls.push(`${method} ${url}`);
    if (method === 'GET') return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 });
    return new Response(JSON.stringify({ number: 5, html_url: 'https://github.com/owner/repo/pull/5' }), { status: 201 });
  }) as unknown as typeof fetch;

  const task = insertTask({ id: randomUUID(), prompt: '격리해서 올리기', preset: 'build-fix', workspacePath: repo, isolated: true });
  startScheduler();
  try {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && getTask(task.id)!.status !== 'completed') await sleep(25);
    assert.equal(getTask(task.id)!.status, 'completed');

    const run = getRun(getTask(task.id)!.runId!)!;
    assert.equal(run.prNumber, 5, 'PR이 만들어졌다');
    assert.ok(run.prBranch?.startsWith('aiteam/'));
    assert.ok(apiCalls.some((c) => c.startsWith('POST') && c.endsWith('/pulls')), `PR 요청이 갔다 (${apiCalls.join(', ')})`);

    // 올라간 가지는 작업 폴더의 커밋이다 — 원래 체크아웃(커밋 하나)이 아니라.
    const wt = getTaskWorktreePath(task.id)!;
    const pushed = git(bare, ['rev-parse', `refs/heads/${run.prBranch}`]);
    assert.equal(pushed, git(wt, ['rev-parse', 'HEAD']));
    assert.notEqual(pushed, mainHead);
    assert.equal(git(bare, ['log', '--format=%s', `${mainHead}..${pushed}`]).split('\n').some((s) => s.startsWith('[devops]')), true);
    assert.equal(git(repo, ['rev-parse', 'HEAD']), mainHead, '원래 폴더는 그대로');

    // 팀장이 수정을 요구했다가 오너가 받아들이는 길(publishRun에 커밋을 지정)도 원래 폴더에서 같은 커밋을 올린다.
    const url = await publishRun({ runId: run.id, task: task.prompt, workspacePath: repo, reviewText: '승인', commit: pushed, acceptedByOwner: true });
    assert.equal(url, 'https://github.com/owner/repo/pull/5');
    assert.equal(git(bare, ['rev-parse', `refs/heads/${run.prBranch}`]), pushed);
  } finally {
    globalThis.fetch = realFetch;
    stopSchedulerForTests();
  }
});
