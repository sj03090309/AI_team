import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ArtifactType } from '@aiteam/shared';
import { git, useTestDb } from './helpers.js';

/**
 * M55 ①: an isolated task publishes exactly like an ordinary one — the branch
 * is pushed from its worktree and a PR is opened — and the push carries the
 * task's own commits, not whatever the owner's checkout happens to be on.
 *
 * Nothing leaves the machine: the push goes to a local bare repository (git is
 * told to rewrite the GitHub URL to it) and the two GitHub API calls are faked.
 */

const dir = useTestDb('aiteam-wt-publish-', { fakeEngine: true });
process.env.GITHUB_TOKEN = 'dummy-token-for-tests';
process.env.AITEAM_MIN_FREE_MB = '0';
process.env.AITEAM_KEEP_AWAKE = '0';

const ID = ['-c', 'user.email=t@t', '-c', 'user.name=t'];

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
const { publishIfApproved } = await import('../src/orchestrator/publish.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');
const { getVerification } = await import('../src/db/verification.js');

test('격리 작업도 작업 폴더에서 가지를 올리고 PR을 만든다', async () => {
  const apiCalls: string[] = [];
  const prBodies: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    apiCalls.push(`${method} ${url}`);
    if (method === 'POST') prBodies.push((JSON.parse(init?.body ?? '{}') as { body?: string }).body ?? '');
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
    // 팀장이 승인했는데 다른 이유로 봐주세요였던 작업엔 "수정을 요구했지만"이라고 쓰지 않는다 (M62).
    assert.match(prBodies.at(-1)!, /확인이 필요하다고 표시된 작업이었지만/);
    assert.doesNotMatch(prBodies.at(-1)!, /팀장은 수정을 요구/);
    await publishRun({ runId: run.id, task: task.prompt, workspacePath: repo, reviewText: '판정: 반려', commit: pushed, acceptedByOwner: true });
    assert.match(prBodies.at(-1)!, /팀장은 수정을 요구했지만/);

    // 판정이 없거나 수정을 요구한 리뷰로는 PR을 만들지 않는다 — "승인"이라는 낱말이 들어 있어도 (M62).
    const calls = apiCalls.length;
    const artifactsByType = new Map<ArtifactType, { id: string; producedBy: string; payload: unknown }>([
      ['diff', { id: 'd', producedBy: 'devops', payload: { filesChanged: ['devops.txt'] } }],
    ]);
    for (const summary of ['승인 기준을 확인했어요', '판정: 승인 보류']) {
      artifactsByType.set('review', { id: 'r', producedBy: 'techlead', payload: { summary } });
      await publishIfApproved({ runId: run.id, task: task.prompt, workspacePath: repo, artifactsByType });
    }
    assert.equal(apiCalls.length, calls, 'GitHub에 아무것도 보내지 않는다');
  } finally {
    globalThis.fetch = realFetch;
    stopSchedulerForTests();
  }
});

test('비밀값 때문에 PR을 못 올리면 그 이유가 작업의 검증 기록에 남는다 (M62)', async () => {
  // Built at run time so this file never holds something that looks like a key.
  const key = `sk-ant-${'a1B2'.repeat(8)}`;
  const posts: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: { method?: string }) => {
    if (init?.method === 'POST') posts.push(url);
    return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 });
  }) as unknown as typeof fetch;

  const task = insertTask({ id: randomUUID(), prompt: `빌드 고치기 ${key}`, preset: 'build-fix', workspacePath: repo, isolated: true });
  startScheduler();
  try {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !['completed', 'needs-review', 'failed'].includes(getTask(task.id)!.status)) await sleep(25);

    const record = getVerification(getTask(task.id)!.runId!)!;
    assert.ok(
      record.items.some((i) => i.key === 'secrets' && /GitHub에는 올리지 않았어요/.test(i.text)),
      `올리지 않은 이유가 화면에 보인다 (${JSON.stringify(record.items)})`,
    );
    assert.ok(!JSON.stringify(record).includes(key), '기록에 비밀값을 남기지 않는다');
    assert.deepEqual(posts, [], 'GitHub에 아무것도 만들지 않는다');
  } finally {
    globalThis.fetch = realFetch;
    stopSchedulerForTests();
  }
});
