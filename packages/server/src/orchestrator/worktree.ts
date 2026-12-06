import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { Task } from '@aiteam/shared';
import { getTaskWorktreePath, listTaskWorktrees, setTaskWorktreePath } from '../db/tasks.js';

/**
 * Per-task git worktrees (M55 ①) — what lets an `isolated` task run beside
 * other work in the same repository.
 *
 * Normal tasks work in the repo's own checkout and wait in one line per folder,
 * because two tasks racing `git add -A` / `git commit` in one working tree
 * corrupt each other. A worktree is a second working tree of the same repo
 * with its own index and its own branch, so that race cannot happen: the task
 * commits its stages onto its own `aiteam/...` branch, in its own directory.
 *
 * Where they live: `<repoParent>/.aiteam-worktrees/<repoName>-<shortTaskId>`,
 * next to the repo and never inside it, so the repo's own `git status` stays
 * clean and nothing here can be swept into a commit. The root's name is also
 * what every removal is checked against (see isManagedWorktreePath) — it is
 * derived from the path itself rather than from server config, so cleanup
 * keeps working after the database or the server moves. (The server's data
 * folder was the other candidate; it would nest the worktrees inside the
 * aiteam repo whenever aiteam works on itself, and tie cleanup to a config.)
 *
 * Nothing in this file ever deletes with `rm`: removal is `git worktree remove`
 * without --force, which refuses a directory with uncommitted work, and the
 * commits themselves live on a local branch that outlasts the directory.
 */

export const WORKTREES_DIR_NAME = '.aiteam-worktrees';

/** `git worktree` output is small, but `git status` in a big checkout is not. */
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Runs git and returns trimmed stdout. Unlike workspace-git's git(), stderr is
 * captured and folded into the thrown message: these commands are expected to
 * fail sometimes (not a repo, branch taken), and the reason ends up in front of
 * the owner, not in a log nobody reads.
 */
function gitOut(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: GIT_MAX_BUFFER,
    }).trim();
  } catch (err) {
    const stderr = (err as { stderr?: Buffer | string }).stderr;
    const detail = (stderr ? String(stderr) : err instanceof Error ? err.message : String(err)).trim();
    throw new Error(detail || 'git 명령이 실패했어요');
  }
}

function realOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function samePath(a: string, b: string): boolean {
  return realOrResolved(a) === realOrResolved(b);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface ListedWorktree {
  path: string;
  /** Git says the directory is gone (prune would drop the registration). */
  prunable: boolean;
}

/** Every working tree git knows for this repo, the main one included. */
function listWorktrees(repoPath: string): ListedWorktree[] {
  const out = gitOut(repoPath, ['worktree', 'list', '--porcelain']);
  const result: ListedWorktree[] = [];
  for (const block of out.split(/\n\s*\n/)) {
    const lines = block.split('\n');
    const first = lines.find((l) => l.startsWith('worktree '));
    if (!first) continue;
    result.push({
      path: first.slice('worktree '.length),
      prunable: lines.some((l) => l === 'prunable' || l.startsWith('prunable ')),
    });
  }
  return result;
}

/**
 * The only kind of directory this module is willing to remove: a direct child
 * of a folder named `.aiteam-worktrees`. Checked on the literal path and, when
 * the directory exists, on where it really points — a symlink dropped inside
 * the root must not be able to aim a removal somewhere else.
 */
export function isManagedWorktreePath(p: string): boolean {
  if (!isAbsolute(p)) return false;
  const abs = resolve(p);
  if (basename(dirname(abs)) !== WORKTREES_DIR_NAME) return false;
  if (!existsSync(abs)) return true;
  const real = realpathSync(abs);
  return basename(dirname(real)) === WORKTREES_DIR_NAME;
}

/** A folder name made of the repo's name — letters, digits and a few safe marks only. */
function safeName(name: string): string {
  return name.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[-.]+|-+$/g, '') || 'repo';
}

/** `<repoParent>/.aiteam-worktrees/<repoName>-<shortTaskId>` for a repo. */
export function defaultWorktreePath(repoPath: string, taskId: string): string {
  const real = realOrResolved(repoPath);
  return join(dirname(real), WORKTREES_DIR_NAME, `${safeName(basename(real))}-${taskId.replace(/-/g, '').slice(0, 8)}`);
}

export type WorktreeResult =
  | { ok: true; path: string; reused: boolean }
  | { ok: false; reason: string };

/**
 * Makes sure a task has its worktree, creating it on first use and finding it
 * again on resume. Never throws: any failure comes back as `{ ok: false }` with
 * a Korean reason, because the caller's answer to every failure is the same —
 * run the task the normal way instead.
 *
 * - `branch` is the local branch the task's stage commits go onto. If it
 *   already exists (a resume whose directory was deleted, or a crash between
 *   creating it and writing the path down) it is checked out again rather
 *   than recreated, so earlier stages' commits come back with it.
 * - `existingPath` is what a previous attempt stored. It is only trusted when
 *   it passes isManagedWorktreePath.
 *
 * The new branch starts at the repo's current HEAD (or `startPoint`) —
 * committed work only. Uncommitted changes in the owner's own checkout stay there.
 */
export function ensureTaskWorktree(params: {
  repoPath: string;
  taskId: string;
  branch: string;
  existingPath?: string | null;
  /**
   * Where a NEW branch starts, instead of the repo's HEAD (M59-E): the commit
   * an unmerged earlier task ended at, or the last commit a resumed run made.
   * Ignored when the branch already exists.
   */
  startPoint?: string | null;
}): WorktreeResult {
  try {
    return createOrFind(params);
  } catch (err) {
    return { ok: false, reason: errorText(err) };
  }
}

function createOrFind(params: {
  repoPath: string;
  taskId: string;
  branch: string;
  existingPath?: string | null;
  startPoint?: string | null;
}): WorktreeResult {
  const { repoPath, taskId, branch, existingPath, startPoint } = params;

  let top: string;
  try {
    top = gitOut(repoPath, ['rev-parse', '--show-toplevel']);
  } catch {
    throw new Error('git 저장소가 아니에요');
  }
  if (!samePath(top, repoPath)) {
    throw new Error('저장소의 가장 바깥 폴더가 아니라서 따로 떼어낼 수 없어요');
  }

  let target: string;
  if (existingPath) {
    if (!isManagedWorktreePath(existingPath)) {
      throw new Error(`저장된 작업 폴더가 ${WORKTREES_DIR_NAME} 밖이라 쓰지 않아요: ${existingPath}`);
    }
    target = resolve(existingPath);
  } else {
    target = defaultWorktreePath(repoPath, taskId);
  }

  const listed = listWorktrees(repoPath).find((w) => samePath(w.path, target));
  const onDisk = existsSync(target);
  if (listed && onDisk && !listed.prunable) return { ok: true, path: target, reused: true };
  if (onDisk && !listed) throw new Error(`같은 이름의 폴더가 이미 있어요: ${target}`);
  // Registered, but the directory was deleted by hand: drop the stale entry so
  // the same path can be added again.
  if (listed && !onDisk) gitOut(repoPath, ['worktree', 'prune']);

  let headSha: string;
  try {
    headSha = gitOut(repoPath, ['rev-parse', '--verify', 'HEAD']);
  } catch {
    throw new Error('아직 커밋이 하나도 없는 저장소예요');
  }
  if (startPoint) {
    try {
      headSha = gitOut(repoPath, ['rev-parse', '--verify', `${startPoint}^{commit}`]);
    } catch {
      throw new Error(`이어서 시작할 커밋을 찾지 못했어요 (${startPoint.slice(0, 7)})`);
    }
  }

  try {
    mkdirSync(dirname(target), { recursive: true });
  } catch (err) {
    throw new Error(`작업 폴더를 둘 자리를 만들지 못했어요 (${dirname(target)}) — ${errorText(err)}`);
  }

  let branchExists = true;
  try {
    gitOut(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  } catch {
    branchExists = false;
  }
  // A path we handed out before, with neither its directory nor its branch left:
  // a fresh checkout from HEAD would carry on as if the earlier stages' commits
  // still existed. Say so instead of quietly starting over.
  if (existingPath && !branchExists) {
    throw new Error('전에 쓰던 작업 폴더와 가지가 둘 다 없어져서 앞 단계의 결과를 되살릴 수 없어요');
  }
  gitOut(
    repoPath,
    branchExists ? ['worktree', 'add', target, branch] : ['worktree', 'add', '-b', branch, target, headSha],
  );
  if (!existsSync(target)) throw new Error('작업 폴더가 만들어지지 않았어요');
  return { ok: true, path: target, reused: false };
}

export type WorktreeRemoval =
  | { status: 'removed'; path: string }
  /** The directory was already gone; only git's leftover record was dropped. */
  | { status: 'gone'; path: string }
  /** Left exactly as it was — uncommitted work, a lock, or a path we refuse to touch. */
  | { status: 'kept'; path: string; reason: string };

/**
 * Removes one task worktree, or leaves it be. Never throws and never forces.
 *
 * Refuses (status 'kept') when the path is not a direct child of a
 * `.aiteam-worktrees` folder, when git does not list it as a working tree of
 * this repo, or when it holds uncommitted changes — the last one is the point:
 * a worktree is where an agent's unfinished work sits, and removing the
 * directory would delete the only copy.
 */
export function removeTaskWorktree(repoPath: string, worktreePath: string): WorktreeRemoval {
  const kept = (reason: string): WorktreeRemoval => ({ status: 'kept', path: worktreePath, reason });
  try {
    if (!isManagedWorktreePath(worktreePath)) {
      return kept(`${WORKTREES_DIR_NAME} 안의 폴더가 아니라서 건드리지 않았어요`);
    }
    const abs = resolve(worktreePath);
    if (!existsSync(repoPath)) return kept('원래 저장소 폴더가 없어서 git으로 정리할 수 없어요');

    if (!existsSync(abs)) {
      gitOut(repoPath, ['worktree', 'prune']);
      return { status: 'gone', path: abs };
    }
    if (!listWorktrees(repoPath).some((w) => samePath(w.path, abs))) {
      return kept('이 저장소의 작업 폴더로 등록돼 있지 않아서 건드리지 않았어요');
    }
    if (gitOut(abs, ['status', '--porcelain']).length > 0) {
      return kept('저장하지 않은 변경이 있어서 그대로 뒀어요');
    }
    // No --force: git's own check (modified/untracked files, locks, submodules)
    // is a second opinion on the one above.
    gitOut(repoPath, ['worktree', 'remove', abs]);
    gitOut(repoPath, ['worktree', 'prune']);
    return { status: 'removed', path: abs };
  } catch (err) {
    return kept(`정리하지 못했어요 — ${errorText(err)}`);
  }
}

// --- Database glue: the task rows that remember where the worktree is ---

/**
 * Removes a task's worktree (if it has one) and forgets the path once it is
 * really gone. A kept worktree stays recorded so a later cleanup can try again.
 * `why` names the trigger for the log ("PR 머지", "작업 삭제", …).
 */
export function cleanupTaskWorktree(task: Pick<Task, 'id' | 'workspacePath'>, why: string): WorktreeRemoval | null {
  const path = getTaskWorktreePath(task.id);
  if (!path) return null;
  const result = removeTaskWorktree(task.workspacePath, path);
  if (result.status !== 'kept') setTaskWorktreePath(task.id, null);
  logRemoval(result, why);
  return result;
}

/**
 * Once a task's result is in the owner's folder (its PR merged, or 내 폴더에
 * 반영, M59-E), its own worktree has done its job. Skipped while the task could
 * still use it — the cleanup is housekeeping and must never pull the floor out
 * from under a run.
 */
export function tidyWorktreeAfterMerge(
  task: Pick<Task, 'id' | 'workspacePath' | 'status'>,
  why = 'PR 머지',
): WorktreeRemoval | null {
  if (task.status === 'running' || task.status === 'paused' || task.status === 'pending') return null;
  return cleanupTaskWorktree(task, why);
}

/** Same, for a worktree whose task row is being (or has been) deleted: the path is passed in. */
export function cleanupWorktreePath(workspacePath: string, worktreePath: string | null, why: string): WorktreeRemoval | null {
  if (!worktreePath) return null;
  const result = removeTaskWorktree(workspacePath, worktreePath);
  logRemoval(result, why);
  return result;
}

/** Every worktree of every task in a folder — run before the folder itself goes to the Trash. */
export function cleanupWorkspaceWorktrees(workspacePath: string, why: string): WorktreeRemoval[] {
  const results: WorktreeRemoval[] = [];
  for (const { taskId, path } of listTaskWorktrees(workspacePath)) {
    const result = removeTaskWorktree(workspacePath, path);
    if (result.status !== 'kept') setTaskWorktreePath(taskId, null);
    logRemoval(result, why);
    results.push(result);
  }
  return results;
}

function logRemoval(result: WorktreeRemoval, why: string): void {
  if (result.status === 'kept') {
    console.warn(`[worktree] ${why}: 작업 폴더를 그대로 뒀어요 (${result.reason}) — ${result.path}`);
  } else {
    console.log(`[worktree] ${why}: 작업 폴더를 정리했어요 — ${result.path}`);
  }
}
