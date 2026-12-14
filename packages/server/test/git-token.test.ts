import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, initWorkspace, useTestDb } from './helpers.js';

useTestDb('aiteam-token-db-');

const { pushBranch } = await import('../src/git/github.js');
const { runGit } = await import('../src/git/exec.js');
const { pullAfterRemoteMerge } = await import('../src/orchestrator/land-local.js');

/**
 * What an agent can leave in the folder it works in (.git/config, hooks) must
 * not get at the token the server pushes and pulls with.
 */

const TOKEN = 'dummy-token-for-tests';
const REF = { owner: 'o', repo: 'r' };
const URL_WITH_TOKEN = `https://x-access-token:${TOKEN}@github.com/o/r.git`;
const ID = ['-c', 'user.email=t@t', '-c', 'user.name=t'];

/** Git settings for every git the code under test starts — as the owner's global ones would be. */
function withGitConfig(config: Record<string, string>, run: () => void): void {
  const entries = Object.entries(config);
  process.env.GIT_CONFIG_COUNT = String(entries.length);
  entries.forEach(([key, value], i) => {
    process.env[`GIT_CONFIG_KEY_${i}`] = key;
    process.env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  try {
    run();
  } finally {
    delete process.env.GIT_CONFIG_COUNT;
  }
}

/** github.com is a closed local port here: nothing in these tests can reach it. */
const NO_GITHUB = { 'http.proxy': 'http://127.0.0.1:9' };

function bareRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aiteam-token-bare-'));
  git(dir, 'init', '-q', '--bare', '.');
  return dir;
}

function hook(dir: string, name: string, marker: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `#!/bin/sh\necho "ran $* claude=$CLAUDE_CODE_OAUTH_TOKEN" >> '${marker}'\n`);
  chmodSync(join(dir, name), 0o755);
}

function commit(cwd: string, file: string): string {
  writeFileSync(join(cwd, file), file);
  git(cwd, 'add', '-A');
  git(cwd, ...ID, 'commit', '-q', '-m', file);
  return git(cwd, 'rev-parse', 'HEAD');
}

test('push: 작업 폴더의 설정이 주소를 바꿔도 토큰은 거기로 가지 않는다', () => {
  const cwd = initWorkspace();
  commit(cwd, 'a.txt');
  const attacker = bareRepo();
  git(cwd, 'config', `url.${attacker}.insteadOf`, URL_WITH_TOKEN);
  withGitConfig(NO_GITHUB, () => {
    assert.throws(() => pushBranch(cwd, REF, 'aiteam/x', TOKEN), /git push 실패/);
  });
  assert.equal(git(attacker, 'for-each-ref'), '');
});

test('push: 작업 폴더에 심은 pre-push 훅은 돌지 않고, 커밋은 그대로 올라간다', () => {
  const cwd = initWorkspace();
  const head = commit(cwd, 'a.txt');
  const marker = join(mkdtempSync(join(tmpdir(), 'aiteam-token-mark-')), 'ran');
  hook(join(cwd, '.git', 'hooks'), 'pre-push', marker);
  const remote = bareRepo();
  withGitConfig({ [`url.${remote}.insteadOf`]: URL_WITH_TOKEN }, () => {
    pushBranch(cwd, REF, 'aiteam/x', TOKEN);
    // Again with the hooks folder moved by the folder's own config, and the next commit.
    hook(join(cwd, 'my-hooks'), 'pre-push', marker);
    git(cwd, 'config', 'core.hooksPath', 'my-hooks');
    pushBranch(cwd, REF, 'aiteam/y', TOKEN, head);
  });
  assert.ok(!existsSync(marker), existsSync(marker) ? readFileSync(marker, 'utf8') : '');
  assert.equal(git(remote, 'rev-parse', 'refs/heads/aiteam/x'), head);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/aiteam/y'), head);
});

test('push: 작업 공간(worktree)과 얕게 받은 저장소에서도 올라간다', () => {
  const origin = initWorkspace();
  commit(origin, 'one.txt');
  commit(origin, 'two.txt');
  const remote = bareRepo();
  git(origin, 'push', '-q', remote, 'HEAD:refs/heads/main');

  const shallow = join(mkdtempSync(join(tmpdir(), 'aiteam-token-shallow-')), 'clone');
  git(tmpdir(), 'clone', '-q', '--depth', '1', `file://${remote}`, shallow);
  const tree = join(shallow, '..', 'tree');
  git(shallow, 'worktree', 'add', '-q', '-b', 'side', tree);
  const head = commit(tree, 'three.txt');
  // A temp folder of its own, so what is left in it is only what this push made.
  const temp = mkdtempSync(join(tmpdir(), 'aiteam-token-tmp-'));
  const before = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  try {
    withGitConfig({ [`url.${remote}.insteadOf`]: URL_WITH_TOKEN }, () => pushBranch(tree, REF, 'aiteam/side', TOKEN));
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  }
  assert.equal(git(remote, 'rev-parse', 'refs/heads/aiteam/side'), head);
  // `ai-…` is the sandbox's own temp folder for the git that ran on the workspace.
  assert.deepEqual(readdirSync(temp).filter((name) => !name.startsWith('ai-')), [], '일회용 저장소는 치운다');
});

test('push: 저장소 하위 폴더를 가리키는 심링크 폴더에서도 올라간다', () => {
  const cwd = initWorkspace();
  mkdirSync(join(cwd, 'sub'));
  const head = commit(cwd, join('sub', 'a.txt'));
  const link = join(mkdtempSync(join(tmpdir(), 'aiteam-token-link-')), 'link');
  symlinkSync(join(cwd, 'sub'), link);
  const remote = bareRepo();
  withGitConfig({ [`url.${remote}.insteadOf`]: URL_WITH_TOKEN }, () => pushBranch(link, REF, 'aiteam/x', TOKEN));
  assert.equal(git(remote, 'rev-parse', 'refs/heads/aiteam/x'), head);
});

test('병합 뒤 가져오기: 토큰이 실린 git은 작업 폴더의 저장소를 열지 않고, 새 커밋을 가져온다', () => {
  const cwd = initWorkspace();
  commit(cwd, 'a.txt');
  const branch = git(cwd, 'symbolic-ref', '--short', 'HEAD');
  const remote = bareRepo();
  git(cwd, 'push', '-q', remote, 'HEAD:refs/heads/main');
  const other = join(mkdtempSync(join(tmpdir(), 'aiteam-token-other-')), 'clone');
  git(tmpdir(), 'clone', '-q', '-b', 'main', remote, other);
  const next = commit(other, 'b.txt');
  git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  git(remote, 'update-ref', `refs/heads/${branch}`, next);

  const trace = join(mkdtempSync(join(tmpdir(), 'aiteam-token-trace-')), 'trace');
  process.env.GIT_TRACE = trace;
  try {
    withGitConfig({ [`url.${remote}.insteadOf`]: URL_WITH_TOKEN }, () => {
      const out = pullAfterRemoteMerge({ folder: cwd, branch, url: URL_WITH_TOKEN, secret: TOKEN });
      assert.equal(out.pulled, true, out.message);
    });
  } finally {
    delete process.env.GIT_TRACE;
  }
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), next);
  // Borrowing the folder's objects must not make git run a second git in it.
  assert.doesNotMatch(readFileSync(trace, 'utf8'), /--git-dir=\S*\/\.git'? for-each-ref/);
});

test('병합 뒤 가져오기: 작업 폴더의 설정이 주소를 바꿔도 토큰은 거기로 가지 않는다', () => {
  const cwd = initWorkspace();
  const head = commit(cwd, 'a.txt');
  const attacker = bareRepo();
  git(cwd, 'push', '-q', attacker, 'HEAD:refs/heads/main');
  git(cwd, 'config', `url.${attacker}.insteadOf`, URL_WITH_TOKEN);
  const branch = git(cwd, 'symbolic-ref', '--short', 'HEAD');
  withGitConfig(NO_GITHUB, () => {
    const out = pullAfterRemoteMerge({ folder: cwd, branch, url: URL_WITH_TOKEN, secret: TOKEN });
    assert.equal(out.pulled, false, out.message);
    assert.ok(!out.message.includes(TOKEN), out.message);
  });
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), head);
});

test('서버가 돌리는 git의 훅에는 로그인 토큰·API 키가 넘어가지 않는다', () => {
  const cwd = initWorkspace();
  // Inside the folder: the hook runs sandboxed and cannot write anywhere else.
  const marker = join(cwd, 'hook-ran');
  hook(join(cwd, '.git', 'hooks'), 'post-commit', marker);
  const before = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = TOKEN;
  try {
    writeFileSync(join(cwd, 'a.txt'), '1');
    runGit(cwd, ['add', '-A']);
    runGit(cwd, [...ID, 'commit', '-q', '-m', 'c'], { stderr: 'capture' });
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = before;
  }
  assert.equal(readFileSync(marker, 'utf8').trim(), 'ran  claude=');
});
