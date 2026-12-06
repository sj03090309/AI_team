import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * M55 ①: the git side of per-task worktrees — making one, finding it again,
 * and (the part that must never go wrong) removing only what is safe to remove.
 *
 * All on throwaway repos. Each repo sits in its own parent folder, because the
 * worktrees go in `<repoParent>/.aiteam-worktrees` and two repos sharing a
 * parent would share that root.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-wt-git-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';

const {
  ensureTaskWorktree,
  removeTaskWorktree,
  isManagedWorktreePath,
  defaultWorktreePath,
  cleanupTaskWorktree,
  cleanupWorkspaceWorktrees,
  WORKTREES_DIR_NAME,
} = await import('../src/orchestrator/worktree.js');
const { insertTask, getTaskWorktreePath, setTaskWorktreePath } = await import('../src/db/tasks.js');

const ID = ['-c', 'user.email=t@t', '-c', 'user.name=t'];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function makeRepo(name = 'proj'): { parent: string; repo: string } {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-wt-repo-')));
  const repo = join(parent, name);
  mkdirSync(repo);
  git(repo, ['init', '-q', '.']);
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(repo, ['add', '-A']);
  git(repo, [...ID, 'commit', '-q', '-m', 'init']);
  return { parent, repo };
}

function worktreeListed(repo: string, path: string): boolean {
  return git(repo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .some((l) => l === `worktree ${path}`);
}

test('작업 폴더는 저장소 옆 .aiteam-worktrees 안에 만들어지고, 원래 체크아웃은 그대로다', () => {
  const { parent, repo } = makeRepo();
  const taskId = randomUUID();
  const branch = 'aiteam/test-1234567';
  const mainBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const mainHead = git(repo, ['rev-parse', 'HEAD']);

  const r = ensureTaskWorktree({ repoPath: repo, taskId, branch });
  assert.ok(r.ok, r.ok ? '' : r.reason);
  assert.equal(r.path, join(parent, WORKTREES_DIR_NAME, `proj-${taskId.replace(/-/g, '').slice(0, 8)}`));
  assert.equal(r.path, defaultWorktreePath(repo, taskId));
  assert.equal(r.reused, false);
  assert.ok(existsSync(join(r.path, 'README.md')), '저장소의 파일이 체크아웃돼 있어야 한다');
  assert.equal(git(r.path, ['rev-parse', '--abbrev-ref', 'HEAD']), branch);

  // The owner's own checkout is untouched: same branch, same commit, clean,
  // and nothing was created inside it.
  assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), mainBranch);
  assert.equal(git(repo, ['rev-parse', 'HEAD']), mainHead);
  assert.equal(git(repo, ['status', '--porcelain']), '');
  assert.ok(!existsSync(join(repo, WORKTREES_DIR_NAME)));

  // A commit made in the worktree lands on its branch, not on the main one.
  writeFileSync(join(r.path, 'work.txt'), 'x\n');
  git(r.path, ['add', '-A']);
  git(r.path, [...ID, 'commit', '-q', '-m', '[pm] 작업']);
  assert.equal(git(repo, ['rev-parse', 'HEAD']), mainHead, '원래 가지는 움직이지 않는다');
  assert.equal(git(repo, ['rev-parse', branch]), git(r.path, ['rev-parse', 'HEAD']));
});

test('이미 있는 작업 폴더는 그대로 다시 찾고, 지워졌으면 같은 가지에서 되살린다', () => {
  const { repo } = makeRepo();
  const taskId = randomUUID();
  const branch = 'aiteam/resume-1234567';

  const first = ensureTaskWorktree({ repoPath: repo, taskId, branch });
  assert.ok(first.ok);
  writeFileSync(join(first.path, 'stage1.txt'), 'pm done\n');
  git(first.path, ['add', '-A']);
  git(first.path, [...ID, 'commit', '-q', '-m', '[pm] 첫 단계']);

  const again = ensureTaskWorktree({ repoPath: repo, taskId, branch, existingPath: first.path });
  assert.ok(again.ok);
  assert.equal(again.path, first.path, '다시 해도 같은 폴더여야 한다');
  assert.equal(again.reused, true);

  // Someone deleted the directory by hand. The branch still holds the stage
  // commits, so the same path comes back with them.
  rmSync(first.path, { recursive: true, force: true });
  const revived = ensureTaskWorktree({ repoPath: repo, taskId, branch, existingPath: first.path });
  assert.ok(revived.ok, revived.ok ? '' : revived.reason);
  assert.equal(revived.path, first.path);
  assert.equal(revived.reused, false);
  assert.equal(readFileSync(join(first.path, 'stage1.txt'), 'utf-8'), 'pm done\n', '앞 단계의 커밋이 되살아나야 한다');
});

test('폴더도 가지도 둘 다 없어졌으면 조용히 새로 시작하지 않고 이유를 돌려준다', () => {
  const { repo } = makeRepo();
  const taskId = randomUUID();
  const branch = 'aiteam/lost-1234567';
  const first = ensureTaskWorktree({ repoPath: repo, taskId, branch });
  assert.ok(first.ok);
  git(repo, ['worktree', 'remove', '--force', first.path]);
  git(repo, ['branch', '-D', branch]);

  const r = ensureTaskWorktree({ repoPath: repo, taskId, branch, existingPath: first.path });
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.reason, /되살릴 수 없어요/);
  assert.ok(!existsSync(first.path), '빈 폴더를 새로 만들어 앞 단계 결과가 있는 척하지 않는다');
});

test('git 저장소가 아니면 만들지 않고 이유를 돌려준다 (작업은 원래 방식으로 간다)', () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-wt-nogit-')));
  const folder = join(parent, 'plain');
  mkdirSync(folder);
  // The suite's temp folder can itself sit inside a git checkout; keep git
  // from finding that one.
  const savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = parent;
  try {
    const r = ensureTaskWorktree({ repoPath: folder, taskId: randomUUID(), branch: 'aiteam/x-1234567' });
    assert.equal(r.ok, false);
    assert.match(r.ok ? '' : r.reason, /git 저장소가 아니에요/);
    assert.ok(!existsSync(join(parent, WORKTREES_DIR_NAME)), '아무것도 만들지 않는다');
  } finally {
    if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
  }
});

test('커밋이 없는 저장소와 저장소 안쪽 하위 폴더도 만들지 않는다', () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-wt-empty-')));
  const empty = join(parent, 'empty');
  mkdirSync(empty);
  git(empty, ['init', '-q', '.']);
  const none = ensureTaskWorktree({ repoPath: empty, taskId: randomUUID(), branch: 'aiteam/x-1234567' });
  assert.equal(none.ok, false);
  assert.match(none.ok ? '' : none.reason, /커밋이 하나도 없는/);

  const { repo } = makeRepo();
  mkdirSync(join(repo, 'sub'));
  const sub = ensureTaskWorktree({ repoPath: join(repo, 'sub'), taskId: randomUUID(), branch: 'aiteam/y-1234567' });
  assert.equal(sub.ok, false);
  assert.match(sub.ok ? '' : sub.reason, /가장 바깥/);
});

test('저장해 둔 경로가 .aiteam-worktrees 밖이면 믿지 않는다', () => {
  const { parent, repo } = makeRepo();
  const elsewhere = join(parent, 'elsewhere');
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, 'keep.txt'), 'k');
  const r = ensureTaskWorktree({ repoPath: repo, taskId: randomUUID(), branch: 'aiteam/z-1234567', existingPath: elsewhere });
  assert.equal(r.ok, false);
  assert.ok(existsSync(join(elsewhere, 'keep.txt')));
});

test('깨끗한 작업 폴더는 지워지고, 가지(커밋)는 남는다', () => {
  const { repo } = makeRepo();
  const branch = 'aiteam/clean-1234567';
  const r = ensureTaskWorktree({ repoPath: repo, taskId: randomUUID(), branch });
  assert.ok(r.ok);
  writeFileSync(join(r.path, 'done.txt'), 'x\n');
  git(r.path, ['add', '-A']);
  git(r.path, [...ID, 'commit', '-q', '-m', '[devops] 끝']);
  const tip = git(r.path, ['rev-parse', 'HEAD']);

  const removal = removeTaskWorktree(repo, r.path);
  assert.equal(removal.status, 'removed');
  assert.ok(!existsSync(r.path), '폴더가 없어져야 한다');
  assert.ok(!worktreeListed(repo, r.path), 'git 기록에서도 사라져야 한다');
  assert.equal(git(repo, ['rev-parse', branch]), tip, '일한 결과(커밋)는 가지에 그대로 있다');
});

test('저장하지 않은 변경이 있는 작업 폴더는 건드리지 않는다', () => {
  const { repo } = makeRepo();

  const untracked = ensureTaskWorktree({ repoPath: repo, taskId: randomUUID(), branch: 'aiteam/dirty-a-1234567' });
  assert.ok(untracked.ok);
  writeFileSync(join(untracked.path, 'unsaved.txt'), '아직 커밋 안 한 일\n');
  const r1 = removeTaskWorktree(repo, untracked.path);
  assert.equal(r1.status, 'kept');
  assert.equal(readFileSync(join(untracked.path, 'unsaved.txt'), 'utf-8'), '아직 커밋 안 한 일\n');
  assert.ok(worktreeListed(repo, untracked.path), '등록도 그대로');

  const modified = ensureTaskWorktree({ repoPath: repo, taskId: randomUUID(), branch: 'aiteam/dirty-b-1234567' });
  assert.ok(modified.ok);
  writeFileSync(join(modified.path, 'README.md'), '고친 내용\n');
  const r2 = removeTaskWorktree(repo, modified.path);
  assert.equal(r2.status, 'kept');
  assert.equal(readFileSync(join(modified.path, 'README.md'), 'utf-8'), '고친 내용\n');
});

test('이미 디렉터리가 없어진 작업 폴더는 기록만 정리한다', () => {
  const { repo } = makeRepo();
  const r = ensureTaskWorktree({ repoPath: repo, taskId: randomUUID(), branch: 'aiteam/gone-1234567' });
  assert.ok(r.ok);
  rmSync(r.path, { recursive: true, force: true });
  const removal = removeTaskWorktree(repo, r.path);
  assert.equal(removal.status, 'gone');
  assert.ok(!worktreeListed(repo, r.path));
});

test('.aiteam-worktrees 밖의 경로는 어떤 경우에도 지우지 않는다', () => {
  const { parent, repo } = makeRepo();
  const sibling = join(parent, 'other-project');
  mkdirSync(sibling);
  writeFileSync(join(sibling, 'precious.txt'), 'p');

  // A real folder, a symlink inside the root pointing out of it, and the repo itself.
  const root = join(parent, WORKTREES_DIR_NAME);
  mkdirSync(root);
  const link = join(root, 'link');
  symlinkSync(sibling, link);

  for (const target of [repo, parent, sibling, link, root, '/', '상대/경로']) {
    assert.equal(isManagedWorktreePath(target), false, `${target}은(는) 지울 수 있는 경로가 아니다`);
    const removal = removeTaskWorktree(repo, target);
    assert.equal(removal.status, 'kept', `${target}`);
  }
  assert.ok(existsSync(join(repo, 'README.md')), '저장소 본체는 그대로');
  assert.ok(existsSync(join(sibling, 'precious.txt')), '링크가 가리키는 폴더도 그대로');
});

test('.aiteam-worktrees 안이어도 git이 모르는 폴더는 지우지 않는다', () => {
  const { parent, repo } = makeRepo();
  const stray = join(parent, WORKTREES_DIR_NAME, 'proj-stray');
  mkdirSync(stray, { recursive: true });
  writeFileSync(join(stray, 'note.txt'), 'n');
  assert.equal(isManagedWorktreePath(stray), true);
  const removal = removeTaskWorktree(repo, stray);
  assert.equal(removal.status, 'kept');
  assert.ok(existsSync(join(stray, 'note.txt')));
});

test('작업 기록과 연결된 정리: 깨끗하면 경로를 지우고, 저장 안 된 변경이 있으면 경로를 남긴다', () => {
  const { repo } = makeRepo();
  const add = (n: string) => insertTask({ id: randomUUID(), prompt: n, preset: 'build-fix', workspacePath: repo, isolated: true });

  const clean = add('깨끗');
  const cleanWt = ensureTaskWorktree({ repoPath: repo, taskId: clean.id, branch: 'aiteam/c-1234567' });
  assert.ok(cleanWt.ok);
  setTaskWorktreePath(clean.id, cleanWt.path);

  const dirty = add('더러움');
  const dirtyWt = ensureTaskWorktree({ repoPath: repo, taskId: dirty.id, branch: 'aiteam/d-1234567' });
  assert.ok(dirtyWt.ok);
  setTaskWorktreePath(dirty.id, dirtyWt.path);
  writeFileSync(join(dirtyWt.path, 'wip.txt'), 'w');

  assert.equal(cleanupTaskWorktree(dirty, 'test')?.status, 'kept');
  assert.equal(getTaskWorktreePath(dirty.id), dirtyWt.path, '남겨 뒀으니 기록도 남긴다');
  assert.ok(existsSync(join(dirtyWt.path, 'wip.txt')));

  assert.equal(cleanupTaskWorktree(clean, 'test')?.status, 'removed');
  assert.equal(getTaskWorktreePath(clean.id), null);
  assert.ok(!existsSync(cleanWt.path));

  // 폴더 통째로 정리: 이번엔 깨끗한 것 하나가 더 있다.
  const another = add('또 하나');
  const anotherWt = ensureTaskWorktree({ repoPath: repo, taskId: another.id, branch: 'aiteam/e-1234567' });
  assert.ok(anotherWt.ok);
  setTaskWorktreePath(another.id, anotherWt.path);
  const results = cleanupWorkspaceWorktrees(repo, 'test');
  assert.deepEqual(results.map((x) => x.status).sort(), ['kept', 'removed']);
  assert.equal(getTaskWorktreePath(another.id), null);
  assert.equal(getTaskWorktreePath(dirty.id), dirtyWt.path);
  assert.ok(existsSync(join(dirtyWt.path, 'wip.txt')), '저장 안 된 일은 끝까지 남는다');
});
