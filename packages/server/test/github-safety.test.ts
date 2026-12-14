import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { branchNameFor, pushBranch } from '../src/git/github.js';
import { guardBashCommand } from '../src/engine/claude-agent.js';
import { git, initWorkspace } from './helpers.js';

/**
 * The push token is the most dangerous secret this app can hold — it can write
 * to the owner's repositories, and agents run Bash unattended all night. These
 * tests pin the two things that keep it out of their reach.
 */

test('에이전트는 여전히 git push를 실행할 수 없다', () => {
  const ws = '/tmp/ws';
  for (const cmd of [
    'git push',
    'git push origin main',
    'git push --force origin HEAD',
  ]) {
    assert.notEqual(guardBashCommand(ws, cmd), null, `허용되면 안 됨: ${cmd}`);
  }
});

test('토큰을 훔치려는 셸 시도도 막힌다', () => {
  const ws = '/tmp/ws';
  for (const cmd of [
    'env',                       // 허용리스트 밖
    'printenv GITHUB_TOKEN',     // 허용리스트 밖
    'cat ~/.git-credentials',    // 워크스페이스 밖 경로
    'echo $GITHUB_TOKEN',        // 셸 메타문자($)
  ]) {
    assert.notEqual(guardBashCommand(ws, cmd), null, `허용되면 안 됨: ${cmd}`);
  }
});

test('브랜치 이름은 항상 aiteam/ 네임스페이스 (기본 브랜치와 충돌 불가)', () => {
  for (const [title, run] of [
    ['캘린더 웹사이트 만들어줘', 'abcdef1234'],
    ['fix login bug', '0000000'],
    ['!!!', '9999999'],
  ] as const) {
    const b = branchNameFor(title, run);
    assert.ok(b.startsWith('aiteam/'), b);
    assert.ok(!/\s/.test(b), `공백 있으면 안 됨: ${b}`);
    assert.notEqual(b, 'main');
    assert.notEqual(b, 'master');
  }
});

test('제목이 비어도 안전한 브랜치명이 나온다', () => {
  const b = branchNameFor('', 'abc1234');
  assert.equal(b, 'aiteam/task-abc1234');
});

test('머지는 머지 커밋이 먼저고, 저장소가 막아두면(405) 다음 방식으로 넘어간다', async () => {
  const { mergePullRequest } = await import('../src/git/github.js');
  const tried: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    const method = JSON.parse(init.body).merge_method as string;
    tried.push(method);
    return method === 'squash'
      ? new Response('{}', { status: 200 })
      : new Response('{"message":"Merge commits are not allowed"}', { status: 405 });
  }) as unknown as typeof fetch;
  try {
    await mergePullRequest({ owner: 'o', repo: 'r' }, 't', 1, 'title');
  } finally {
    globalThis.fetch = realFetch;
  }
  // A squash would land different commits than the ones already on the
  // owner's local branch, so it is only the last resort.
  assert.deepEqual(tried, ['merge', 'rebase', 'squash']);
});

test('충돌·권한 같은 다른 실패는 방식을 바꿔도 소용없으니 바로 알린다', async () => {
  const { mergePullRequest } = await import('../src/git/github.js');
  const tried: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    tried.push(JSON.parse(init.body).merge_method);
    return new Response('{"message":"Head branch was modified"}', { status: 409 });
  }) as unknown as typeof fetch;
  try {
    await assert.rejects(mergePullRequest({ owner: 'o', repo: 'r' }, 't', 1, 'title'), /409/);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(tried, ['merge']);
});

test('push가 실패해도 토큰은 오류(화면·로그에 나가는 것)에 남지 않는다', () => {
  const token = 'dummy-token-for-tests';
  const cwd = initWorkspace();
  // git rewrites the URL to a folder that isn't there: nothing leaves the machine,
  // and git's own complaint names the address, token and all. Set through the
  // environment — the folder's own config is not read for a push.
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'url./nonexistent/.insteadOf';
  process.env.GIT_CONFIG_VALUE_0 = 'https://x-access-token:';
  try {
    assert.throws(
      () => pushBranch(cwd, { owner: 'o', repo: 'r' }, 'aiteam/x', token),
      (err: Error) => {
        assert.match(err.message, /git push 실패.*\*\*\*@github\.com/);
        assert.ok(!inspect(err, { depth: 5 }).includes(token), '오류의 어느 속성에도 없어야 한다');
        return true;
      },
    );
  } finally {
    delete process.env.GIT_CONFIG_COUNT;
  }
});
