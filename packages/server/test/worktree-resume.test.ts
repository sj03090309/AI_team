import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * M55 ①: an isolated task that hits a rate limit mid-run goes to sleep, and
 * wakes up in the SAME worktree — the stages it already committed are still
 * there, and the next ones land on top of them. A resume that quietly started
 * a second worktree would lose the first stages' work.
 *
 * The fake engine rate-limits the named stage once (AITEAM_TEST_RL_STAGE) and
 * reports a reset three seconds out.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-wt-resume-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_TEST_RL_STAGE = 'devops';
process.env.AITEAM_TEST_RL_RESET_SECS = '2';
process.env.AITEAM_MIN_FREE_MB = '0';
process.env.AITEAM_KEEP_AWAKE = '0';

const ID = ['-c', 'user.email=t@t', '-c', 'user.name=t'];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

const { insertTask, getTask, getTaskWorktreePath } = await import('../src/db/tasks.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');

test('한도에 걸려 쉬었다가 이어서 해도 같은 작업 폴더에서 이어간다', async () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-wt-resume-repo-')));
  const repo = join(parent, 'proj');
  mkdirSync(repo);
  git(repo, ['init', '-q', '.']);
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(repo, ['add', '-A']);
  git(repo, [...ID, 'commit', '-q', '-m', 'init']);
  const mainHead = git(repo, ['rev-parse', 'HEAD']);

  const task = insertTask({ id: randomUUID(), prompt: '쉬었다 이어하기', preset: 'build-fix', workspacePath: repo, isolated: true });
  startScheduler();
  try {
    // 1) devops 차례에서 한도에 걸려 paused가 될 때까지.
    let pausedPath: string | null = null;
    const pauseDeadline = Date.now() + 20_000;
    while (Date.now() < pauseDeadline) {
      if (getTask(task.id)!.status === 'paused') {
        pausedPath = getTaskWorktreePath(task.id);
        break;
      }
      await sleep(25);
    }
    assert.ok(pausedPath, '한도에 걸려 쉬는 상태까지 갔어야 한다');
    assert.ok(existsSync(join(pausedPath, 'pm.txt')), '쉬기 전에 끝낸 pm 단계의 결과가 그 폴더에 있다');
    assert.ok(!existsSync(join(repo, 'pm.txt')), '원래 폴더에는 없다');

    // 2) 한도가 풀리면 이어서 끝까지.
    const doneDeadline = Date.now() + 30_000;
    while (Date.now() < doneDeadline && getTask(task.id)!.status !== 'completed') await sleep(50);
    assert.equal(getTask(task.id)!.status, 'completed');

    assert.equal(getTaskWorktreePath(task.id), pausedPath, '이어서 한 뒤에도 같은 작업 폴더');
    const folders = readdirSync(join(parent, '.aiteam-worktrees'));
    assert.equal(folders.length, 1, '작업 폴더가 새로 하나 더 생기면 안 된다');

    // 앞 단계와 뒤 단계가 한 가지 위에 차례로 쌓였다.
    for (const f of ['pm.txt', 'devops.txt']) assert.ok(existsSync(join(pausedPath, f)), f);
    const subjects = git(pausedPath, ['log', '--format=%s', `${mainHead}..HEAD`]).split('\n').reverse();
    // (팀장 리뷰는 변경이 작으면 자동 승인으로 건너뛰어서 커밋이 없다.)
    const stageOrder = subjects.filter((s) => /^\[(pm|devops)\]/.test(s)).map((s) => s.slice(1, s.indexOf(']')));
    assert.deepEqual(stageOrder, ['pm', 'devops']);
    assert.ok(subjects.some((s) => s.startsWith('[wip] devops')), '한도에 걸릴 때 남긴 임시 저장 커밋도 같은 가지에 있다');

    // 원래 폴더는 처음부터 끝까지 그대로.
    assert.equal(git(repo, ['rev-parse', 'HEAD']), mainHead);
    assert.ok(!existsSync(join(repo, 'devops.txt')));
  } finally {
    stopSchedulerForTests();
  }
});
