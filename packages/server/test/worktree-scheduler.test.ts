import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * M55 ①: isolated tasks through the real scheduler, on the fake engine (zero
 * tokens) with a per-stage delay so polling can actually see overlap.
 *
 * - isolated tasks of one repo run at the same time, each in its own worktree
 * - ordinary tasks of one repo still go one at a time
 * - the global concurrency limit still holds
 * - when a worktree can't be had, the task runs the normal way — and still
 *   doesn't overlap another task in that folder
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-wt-sched-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_TEST_STAGE_DELAY_MS = '100';
process.env.AITEAM_MIN_FREE_MB = '0';
process.env.AITEAM_KEEP_AWAKE = '0';

const ID = ['-c', 'user.email=t@t', '-c', 'user.name=t'];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

/** A repo in its own parent folder, so each test has its own `.aiteam-worktrees`. */
function makeRepo(withCommit = true): { parent: string; repo: string } {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-wt-sched-repo-')));
  const repo = join(parent, 'proj');
  mkdirSync(repo);
  git(repo, ['init', '-q', '.']);
  if (withCommit) {
    writeFileSync(join(repo, 'README.md'), 'hello\n');
    git(repo, ['add', '-A']);
    git(repo, [...ID, 'commit', '-q', '-m', 'init']);
  }
  return { parent, repo };
}

const { insertTask, listTasks, getTask, getTaskWorktreePath } = await import('../src/db/tasks.js');
const { getRun } = await import('../src/db/runs.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');

const add = (repo: string, prompt: string, isolated: boolean) =>
  insertTask({ id: randomUUID(), prompt, preset: 'build-fix', workspacePath: repo, isolated });

/** Polls until every id is in a final status; reports how many ran at once and which pairs overlapped. */
async function observe(ids: string[], timeoutMs = 20_000) {
  const overlapping = new Set<string>();
  let maxRunning = 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const byId = new Map(listTasks().map((t) => [t.id, t]));
    const running = ids.filter((id) => byId.get(id)!.status === 'running');
    maxRunning = Math.max(maxRunning, running.length);
    for (const a of running) for (const b of running) if (a < b) overlapping.add(`${a}|${b}`);
    if (ids.every((id) => ['completed', 'failed', 'needs-review', 'cancelled'].includes(byId.get(id)!.status))) break;
    await sleep(20);
  }
  return { overlapping, maxRunning };
}

const overlapped = (o: Set<string>, a: string, b: string) => o.has(a < b ? `${a}|${b}` : `${b}|${a}`);

test('같은 저장소의 격리 작업 둘은 동시에 돌고, 각자 자기 작업 폴더에서 일한다', async () => {
  const { parent, repo } = makeRepo();
  const mainHead = git(repo, ['rev-parse', 'HEAD']);
  const a = add(repo, '격리 A', true);
  const b = add(repo, '격리 B', true);
  startScheduler();
  try {
    const { overlapping } = await observe([a.id, b.id]);
    assert.equal(getTask(a.id)!.status, 'completed');
    assert.equal(getTask(b.id)!.status, 'completed');
    assert.ok(overlapped(overlapping, a.id, b.id), '같은 저장소인데도 두 격리 작업이 동시에 running이던 순간이 있어야 한다');

    const wa = getTaskWorktreePath(a.id)!;
    const wb = getTaskWorktreePath(b.id)!;
    assert.ok(wa && wb && wa !== wb, '작업마다 다른 작업 폴더');
    assert.equal(join(wa, '..'), join(parent, '.aiteam-worktrees'), '저장소 옆 .aiteam-worktrees 안');
    for (const wt of [wa, wb]) {
      assert.ok(existsSync(join(wt, 'devops.txt')), '그 폴더 안에서 단계가 일했다');
      const log = git(wt, ['log', '--format=%s']);
      assert.match(log, /\[pm\]/);
      assert.match(log, /\[devops\]/);
    }
    // 원래 폴더는 건드리지 않았다.
    assert.ok(!existsSync(join(repo, 'devops.txt')));
    assert.equal(git(repo, ['rev-parse', 'HEAD']), mainHead);
    assert.equal(git(repo, ['status', '--porcelain']), '');
    assert.equal(git(repo, ['branch', '--list', 'aiteam/*']).split('\n').filter(Boolean).length, 2, '작업마다 가지 하나');
  } finally {
    stopSchedulerForTests();
  }
});

test('격리하지 않은 작업은 여전히 한 폴더에서 한 줄로 선다 (격리 작업과는 겹칠 수 있다)', async () => {
  const { repo } = makeRepo();
  const n1 = add(repo, '일반 1', false);
  const n2 = add(repo, '일반 2', false);
  const iso = add(repo, '격리 3', true);
  startScheduler();
  try {
    const { overlapping } = await observe([n1.id, n2.id, iso.id]);
    for (const t of [n1, n2, iso]) assert.equal(getTask(t.id)!.status, 'completed', t.prompt);

    assert.ok(!overlapped(overlapping, n1.id, n2.id), '일반 작업끼리는 절대 겹치면 안 된다 (같은 체크아웃의 git 경합)');
    assert.ok(overlapped(overlapping, n1.id, iso.id), '격리 작업은 일반 작업이 일하는 중에도 시작할 수 있다');

    // 일반 작업은 원래 폴더에서, 격리 작업은 자기 폴더에서 일했다.
    assert.ok(existsSync(join(repo, 'devops.txt')));
    assert.equal(getTaskWorktreePath(n1.id), null);
    assert.equal(getTaskWorktreePath(n2.id), null);
    assert.ok(getTaskWorktreePath(iso.id));
  } finally {
    stopSchedulerForTests();
  }
});

test('격리 작업이 많아도 전체 동시 실행 한도(기본 2)는 지킨다', async () => {
  const { repo } = makeRepo();
  const ids = [1, 2, 3].map((n) => add(repo, `격리 ${n}`, true).id);
  startScheduler();
  try {
    const { maxRunning } = await observe(ids, 30_000);
    for (const id of ids) assert.equal(getTask(id)!.status, 'completed');
    assert.equal(maxRunning, 2, '둘까지 동시에, 셋은 안 된다');
  } finally {
    stopSchedulerForTests();
  }
});

test('작업 폴더를 못 만들면 작업은 원래 방식으로 가고, 이유를 남기고, 그 폴더의 다른 작업과 겹치지 않는다', async () => {
  const { parent, repo } = makeRepo();
  // 작업 폴더를 둘 자리(.aiteam-worktrees)가 파일이라 만들 수 없다.
  writeFileSync(join(parent, '.aiteam-worktrees'), '막힌 자리');

  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };

  const plain = add(repo, '일반', false);
  const iso = add(repo, '격리인데 폴더를 못 만듦', true);
  startScheduler();
  try {
    const { overlapping } = await observe([plain.id, iso.id]);
    console.warn = realWarn;

    assert.equal(getTask(plain.id)!.status, 'completed');
    assert.equal(getTask(iso.id)!.status, 'completed', '작업 폴더를 못 만든 것 때문에 작업이 실패하면 안 된다');
    assert.ok(!overlapped(overlapping, plain.id, iso.id), '원래 폴더에서 일하게 된 작업은 그 폴더의 다른 작업과 겹치면 안 된다');

    assert.equal(getTask(iso.id)!.isolated, false, '일반 작업으로 바꿔 둔다');
    assert.equal(getTaskWorktreePath(iso.id), null);
    assert.ok(
      warnings.some((w) => w.includes('원래 폴더에서 차례대로 해요')),
      `이유가 로그에 남아야 한다 (로그: ${warnings.join(' / ')})`,
    );
    // 원래 폴더에서 일했다.
    const log = git(repo, ['log', '--format=%s']);
    assert.equal(log.split('\n').filter((l) => l.startsWith('[pm]')).length, 2, '두 작업 모두 원래 폴더에 커밋했다');
  } finally {
    console.warn = realWarn;
    stopSchedulerForTests();
  }
});

test('커밋이 없는 새 저장소에서도 격리 작업은 실패하지 않고 원래 방식으로 끝난다', async () => {
  const { repo } = makeRepo(false);
  const iso = add(repo, '막 만든 저장소', true);
  startScheduler();
  try {
    await observe([iso.id]);
    assert.equal(getTask(iso.id)!.status, 'completed');
    assert.equal(getTask(iso.id)!.isolated, false);
    assert.ok(existsSync(join(repo, 'devops.txt')));
  } finally {
    stopSchedulerForTests();
  }
});

test('git 저장소가 아닌 폴더: 작업 폴더를 만들려 하지 않고, 원래 방식의 실패 이유 그대로 멈춘다', async () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-wt-sched-nogit-')));
  const folder = join(parent, 'plain');
  mkdirSync(folder);
  const savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = parent;

  const iso = add(folder, '저장소가 아님', true);
  startScheduler();
  try {
    await observe([iso.id]);
    const task = getTask(iso.id)!;
    assert.equal(task.isolated, false);
    assert.equal(getTaskWorktreePath(iso.id), null);
    assert.ok(!existsSync(join(parent, '.aiteam-worktrees')), '아무것도 만들지 않았다');
    // 원래 방식도 git 저장소가 아니면 시작하지 못한다 — 그 이유가 격리 때문이 아니라 그대로 나온다.
    assert.equal(task.status, 'failed');
    assert.match(getRun(task.runId!)!.lastPauseReason ?? '', /git 저장소로 쓸 수 없어요/);
  } finally {
    if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
    stopSchedulerForTests();
  }
});
