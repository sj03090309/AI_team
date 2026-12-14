import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  PREVIEW_FILE_LIMIT,
  type LocalMergePreview,
  type LocalMergeResult,
  type LocalSyncOutcome,
  type Task,
} from '@aiteam/shared';
import { getRun, markRunPrMerged } from '../db/runs.js';
import { getTask, getTaskWorkHead, listTasksByWorkspace } from '../db/tasks.js';
import { errorMessage } from '../errors.js';
import { withDetachedRepo } from '../git/detached.js';
import { GIT_MAX_BUFFER, gitErrorOutput, runGit, shortGitOutput } from '../git/exec.js';
import { sandboxEnabled } from '../security/sandbox.js';
import { samePath } from '../paths.js';
import { GIT_COMMIT_AUTHOR } from './workspace-git.js';
import { tidyWorktreeAfterMerge } from './worktree.js';

/**
 * M59-E "내 폴더에 반영": letting a separate workspace's result into the
 * owner's own folder, and pulling a GitHub merge back into it.
 *
 * Everything here touches the folder the owner works in by hand, so the rules
 * are strict and all of them are checked before anything changes:
 * - only a clean folder (nothing unsaved, nothing half-merged) is touched —
 *   ignored files don't count;
 * - never while an ordinary task of the same folder is running in it;
 * - a merge that conflicts is undone on the spot (`git merge --abort`), so the
 *   folder is exactly as it was, and the owner is told which files clashed.
 * Nothing here resets, forces or rewrites history.
 */

/** A merge or fetch must not hold the server forever (a signing prompt, a hung network). */
const GIT_TIMEOUT_MS = 120_000;
/** Unsaved files listed back to the owner — enough to recognise, not a wall. */
const DIRTY_LIST_LIMIT = 8;

class GitError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

function git(
  cwd: string,
  args: string[],
  opts: { timeout?: number; redact?: string; own?: boolean; alsoRead?: string[] } = {},
): string {
  try {
    return runGit(cwd, ['-c', 'core.quotePath=false', ...args], {
      stderr: 'capture',
      maxBuffer: GIT_MAX_BUFFER,
      timeout: opts.timeout ?? GIT_TIMEOUT_MS,
      // Never wait for a password on a terminal nobody is looking at.
      env: { GIT_TERMINAL_PROMPT: '0' },
      own: opts.own,
      sandbox: { alsoRead: opts.alsoRead },
    });
  } catch (err) {
    let detail = gitErrorOutput(err);
    if (opts.redact) detail = detail.split(opts.redact).join('***');
    throw new GitError(shortGitOutput(detail), (err as { status?: number | null }).status ?? null);
  }
}

function gitOk(cwd: string, args: string[]): boolean {
  try {
    git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

function isAncestor(cwd: string, ancestor: string, of: string): boolean {
  return gitOk(cwd, ['merge-base', '--is-ancestor', ancestor, of]);
}

function lines(text: string): string[] {
  return text.split('\n').filter(Boolean);
}

/**
 * The Claude·Codex settings `source` would bring into the folder. They run
 * commands on the owner's machine and the sandbox around git does not write
 * them, so a merge that changes one is left to the owner.
 */
function incomingSettings(folder: string, source: string): string[] {
  if (!sandboxEnabled()) return [];
  const paths = ['.claude', '.codex'].flatMap((name) => [`:(top,icase,glob)**/${name}`, `:(top,icase,glob)**/${name}/**`]);
  return lines(git(folder, ['diff', '--name-only', '--no-renames', `HEAD...${source}`, '--', ...paths])).filter(
    (path) => !/(^|\/)node_modules\//.test(path),
  );
}

const settingsNotice = (files: string[]) =>
  `내 컴퓨터에서 명령을 실행할 수 있는 Claude·Codex 설정(${files.slice(0, 3).join(', ')}${files.length > 3 ? ' 등' : ''})이 바뀌어서 자동으로 합치지 않아요.`;

/**
 * The folder's unsaved changes — modified, staged and untracked files; ignored
 * files are left out, as git itself leaves them out. Null when git cannot say
 * (not a repository, git missing).
 */
export function ownerFolderChanges(folder: string): string[] | null {
  let out: string;
  try {
    out = runGit(folder, ['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '-z'], {
      stderr: 'ignore',
      maxBuffer: GIT_MAX_BUFFER,
      trim: false,
    });
  } catch {
    return null;
  }
  const entries = out.split('\0');
  const files: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    files.push(entry.slice(3));
    // A rename or copy carries its original path as the next entry.
    if (entry[0] === 'R' || entry[0] === 'C') i++;
  }
  return files;
}

/** A merge, rebase, cherry-pick or revert left half-done in the folder — never build on top of one. */
function operationInProgress(folder: string): boolean {
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
    try {
      const p = git(folder, ['rev-parse', '--git-path', name]);
      if (existsSync(resolve(folder, p))) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** The checked-out branch's short name, or null when HEAD is detached. */
function currentBranch(folder: string): string | null {
  try {
    return git(folder, ['symbolic-ref', '--quiet', '--short', 'HEAD']) || null;
  } catch {
    return null;
  }
}

/**
 * An ordinary task of this folder is running in it right now: its agents are
 * editing the very files a merge would write, and git cannot see that until
 * they commit. Separate-workspace tasks don't count — they work elsewhere.
 */
export function folderBusyWithSharedTask(workspacePath: string, exceptTaskId?: string): boolean {
  return listTasksByWorkspace(workspacePath).some(
    (t) => t.id !== exceptTaskId && t.status === 'running' && !t.isolated,
  );
}

function titleOf(task: Pick<Task, 'title' | 'prompt'>): string {
  const raw = task.title.trim() || task.prompt.trim().split('\n')[0] || '이름 없는 작업';
  return raw.length > 60 ? `${raw.slice(0, 59)}…` : raw;
}

/**
 * The commit that IS this task's result: what its branch was at when it
 * finished. Older separate-workspace tasks (from before this was written down)
 * fall back to their branch's tip — they never shared a branch with anyone.
 */
function resultCommit(task: Task): string | null {
  const head = getTaskWorkHead(task.id);
  if (head) return head;
  if (!task.workBranch) return null;
  try {
    return git(task.workspacePath, ['rev-parse', '--verify', `refs/heads/${task.workBranch}^{commit}`]);
  } catch {
    return null;
  }
}

/** Earlier tasks of the same chain (same folder, same branch) — oldest first. */
function chainBefore(task: Task): Task[] {
  if (!task.workBranch) return [];
  return listTasksByWorkspace(task.workspacePath).filter(
    (t) => t.id !== task.id && t.workBranch === task.workBranch && t.position < task.position,
  );
}

interface Readiness {
  /** Ready to look at (and, if `blocked` is null, to merge). */
  source: string;
  sourceBranch: string;
  targetBranch: string | null;
  alreadyMerged: boolean;
  blocked: { reason: 'dirty' | 'busy' | 'not-ready'; message: string; dirtyFiles?: string[] } | null;
}

type ReadinessError = { reason: 'not-ready' | 'git'; message: string; status: 400 | 404 | 409 };

/** Everything that has to be true before the folder is touched, checked in one place for preview and merge. */
function readiness(task: Task): Readiness | ReadinessError {
  if (!task.workBranch) {
    return { reason: 'not-ready', status: 400, message: '이 작업은 내 폴더에서 바로 했어요. 따로 반영할 게 없어요.' };
  }
  if (task.status !== 'completed') {
    return {
      reason: 'not-ready',
      status: 409,
      message:
        task.status === 'needs-review'
          ? '확인이 필요하다고 표시된 작업이에요. 먼저 받아들이거나 다시 시도한 뒤에 반영할 수 있어요.'
          : '끝난 작업만 내 폴더에 반영할 수 있어요.',
    };
  }
  const run = task.runId ? getRun(task.runId) : undefined;
  if (!run) return { reason: 'not-ready', status: 409, message: '이 작업의 실행 기록을 찾지 못했어요.' };
  if (run.prNumber != null && !run.prMergedAt) {
    return {
      reason: 'not-ready',
      status: 409,
      message: 'GitHub에 확인용 변경(PR)이 올라가 있어요. “이대로 반영하기”로 합치면 내 폴더에도 가져와요.',
    };
  }

  const folder = task.workspacePath;
  if (!existsSync(folder)) return { reason: 'git', status: 409, message: `내 폴더를 찾지 못했어요: ${folder}` };
  let top: string;
  try {
    top = git(folder, ['rev-parse', '--show-toplevel']);
  } catch {
    return { reason: 'git', status: 409, message: '내 폴더가 git 저장소가 아니에요.' };
  }
  if (!samePath(top, folder)) {
    return { reason: 'git', status: 409, message: '저장소의 가장 바깥 폴더가 아니라서 반영할 수 없어요.' };
  }

  const source = resultCommit(task);
  if (!source || !gitOk(folder, ['rev-parse', '--verify', '--quiet', `${source}^{commit}`])) {
    return {
      reason: 'git',
      status: 409,
      message: '작업 결과가 있는 가지를 찾지 못했어요. 이미 지워졌을 수 있어요.',
    };
  }

  const targetBranch = currentBranch(folder);
  const alreadyMerged = Boolean(run.prMergedAt) || isAncestor(folder, source, 'HEAD');
  const base: Omit<Readiness, 'blocked'> = { source, sourceBranch: task.workBranch, targetBranch, alreadyMerged };

  if (alreadyMerged) return { ...base, blocked: null };
  if (folderBusyWithSharedTask(folder, task.id)) {
    return {
      ...base,
      blocked: {
        reason: 'busy',
        message: '같은 폴더에서 다른 작업이 지금 일하는 중이라 반영할 수 없어요. 그 작업이 끝난 뒤에 다시 눌러 주세요.',
      },
    };
  }
  if (operationInProgress(folder)) {
    return {
      ...base,
      blocked: {
        reason: 'dirty',
        message: '내 폴더에 하다 만 git 작업(합치기 등)이 남아 있어요. 그걸 먼저 끝내거나 취소한 뒤에 다시 눌러 주세요.',
      },
    };
  }
  if (!targetBranch) {
    return {
      ...base,
      blocked: {
        reason: 'not-ready',
        message: '내 폴더가 지금 어느 가지에도 있지 않아요(특정 커밋을 보고 있는 상태). 가지로 돌아간 뒤에 다시 눌러 주세요.',
      },
    };
  }
  const dirty = ownerFolderChanges(folder);
  if (dirty === null) {
    return { ...base, blocked: { reason: 'not-ready', message: '내 폴더의 상태를 확인하지 못했어요.' } };
  }
  if (dirty.length > 0) {
    return {
      ...base,
      blocked: {
        reason: 'dirty',
        message: `내 폴더에 저장(커밋)하지 않은 변경이 ${dirty.length}개 있어서 지금은 합치지 않아요. 그 변경을 커밋하거나 정리한 뒤에 다시 눌러 주세요. 내 변경은 건드리지 않아요.`,
        dirtyFiles: dirty.slice(0, DIRTY_LIST_LIMIT),
      },
    };
  }
  const settings = incomingSettings(folder, source);
  if (settings.length > 0) {
    return {
      ...base,
      blocked: {
        reason: 'not-ready',
        message: `${settingsNotice(settings)} 내용을 확인한 뒤 「${task.workBranch}」 가지를 직접 합쳐 주세요.`,
      },
    };
  }
  return { ...base, blocked: null };
}

export type PreviewOutcome = { ok: true; preview: LocalMergePreview } | { ok: false; status: 400 | 404 | 409; error: string };

/** What 내 폴더에 반영 would do, said before anything is done. Reads only. */
export function previewLocalMerge(taskId: string): PreviewOutcome {
  const task = getTask(taskId);
  if (!task) return { ok: false, status: 404, error: `작업 "${taskId}"을(를) 찾지 못했어요` };
  const ready = readiness(task);
  if ('status' in ready) return { ok: false, status: ready.status, error: ready.message };

  const folder = task.workspacePath;
  let files: string[] = [];
  let commitCount = 0;
  if (!ready.alreadyMerged) {
    try {
      // Three dots: what the result changed since it split from the folder's branch —
      // exactly what a merge brings in.
      files = lines(git(folder, ['diff', '--name-only', `HEAD...${ready.source}`]));
      commitCount = Number(git(folder, ['rev-list', '--count', `HEAD..${ready.source}`])) || 0;
    } catch (err) {
      return { ok: false, status: 409, error: `바뀔 내용을 읽지 못했어요 · ${(err as Error).message}` };
    }
  }

  const includes = ready.alreadyMerged
    ? []
    : chainBefore(task)
        .filter((t) => {
          const head = getTaskWorkHead(t.id);
          const run = t.runId ? getRun(t.runId) : undefined;
          return head != null && !run?.prMergedAt && !isAncestor(folder, head, 'HEAD') && isAncestor(folder, head, ready.source);
        })
        .map((t) => ({ id: t.id, title: titleOf(t) }));

  return {
    ok: true,
    preview: {
      taskId: task.id,
      folder,
      targetBranch: ready.targetBranch,
      sourceBranch: ready.sourceBranch,
      files: files.slice(0, PREVIEW_FILE_LIMIT),
      fileCount: files.length,
      commitCount,
      includes,
      alreadyMerged: ready.alreadyMerged,
      blockedReason: ready.blocked?.message ?? null,
      dirtyFiles: ready.blocked?.dirtyFiles ?? [],
    },
  };
}

/**
 * Marks this task — and every earlier task of its chain whose result `landedSha`
 * contains — 반영됨: the same `pr_merged_at` a GitHub merge sets, so the list
 * and the pane show one "반영됨" whichever way the work came in. Returns the
 * ids it marked. `cwd` is any checkout of the repository (the commits are shared).
 */
export function markLandedChain(task: Task, landedSha: string, cwd: string): string[] {
  const landed: string[] = [];
  const mark = (t: Task) => {
    const run = t.runId ? getRun(t.runId) : undefined;
    if (!run || run.prMergedAt) return;
    markRunPrMerged(run.id);
    landed.push(t.id);
  };
  mark(task);
  for (const t of chainBefore(task)) {
    const head = getTaskWorkHead(t.id);
    if (head && isAncestor(cwd, head, landedSha)) mark(t);
  }
  return landed;
}

/** After the result is in: worktrees whose job is done, and the branch once nothing on it is left out. */
function tidyAfterLanding(task: Task, landedIds: string[]): void {
  for (const id of landedIds) {
    const t = getTask(id);
    if (t) tidyWorktreeAfterMerge(t, '내 폴더에 반영');
  }
  const branch = task.workBranch;
  if (!branch) return;
  const folder = task.workspacePath;
  try {
    // Someone still working on (or about to resume) this branch keeps it.
    const stillUsed = listTasksByWorkspace(folder).some(
      (t) => t.workBranch === branch && (t.status === 'pending' || t.status === 'running' || t.status === 'paused'),
    );
    if (stillUsed) return;
    if (!isAncestor(folder, `refs/heads/${branch}`, 'HEAD')) return;
    const checkedOut = git(folder, ['worktree', 'list', '--porcelain'])
      .split('\n')
      .some((l) => l === `branch refs/heads/${branch}`);
    if (checkedOut) return;
    // -d, not -D: git itself refuses unless every commit on it is in HEAD.
    git(folder, ['branch', '-d', branch]);
  } catch (err) {
    console.warn(`[land] 다 합친 가지 "${branch}"를 정리하지 못했어요 (그대로 둬도 괜찮아요): ${(err as Error).message}`);
  }
}

/** git's merge-commit identity: the owner's own, or the team's when the folder has none set. */
function identityArgs(folder: string): string[] {
  return gitOk(folder, ['config', 'user.email']) ? [] : GIT_COMMIT_AUTHOR;
}

/**
 * 내 폴더에 반영: merges the task's result into the folder's checked-out
 * branch — a fast-forward when the branch has not moved, a merge commit when
 * it has. Synchronous start to finish on purpose: nothing else in this process
 * can start a run in the folder between the checks and the merge.
 */
export function mergeTaskLocally(taskId: string): { status: 200 | 400 | 404 | 409; result: LocalMergeResult } {
  const task = getTask(taskId);
  if (!task) {
    return { status: 404, result: { ok: false, reason: 'not-ready', message: `작업 "${taskId}"을(를) 찾지 못했어요` } };
  }
  const ready = readiness(task);
  if ('status' in ready) return { status: ready.status, result: { ok: false, reason: ready.reason, message: ready.message } };

  const folder = task.workspacePath;
  if (ready.alreadyMerged) {
    const landedIds = markLandedChain(task, ready.source, folder);
    tidyAfterLanding(task, landedIds);
    return {
      status: 200,
      result: {
        ok: true,
        alreadyMerged: true,
        fastForward: false,
        targetBranch: ready.targetBranch ?? '',
        fileCount: 0,
        landedTaskIds: landedIds,
      },
    };
  }
  if (ready.blocked) {
    return {
      status: 409,
      result: { ok: false, reason: ready.blocked.reason, message: ready.blocked.message, dirtyFiles: ready.blocked.dirtyFiles },
    };
  }

  const target = ready.targetBranch!;
  const before = git(folder, ['rev-parse', 'HEAD']);
  const fastForward = isAncestor(folder, before, ready.source);
  const message = `[AI팀] 반영: ${titleOf(task)}\n\n따로 작업 공간(${ready.sourceBranch})의 결과를 내 폴더에 합쳤어요.`;
  try {
    git(folder, [...identityArgs(folder), 'merge', '--ff', '--no-edit', '-m', message, ready.source]);
  } catch (err) {
    let conflictFiles: string[] = [];
    try {
      conflictFiles = lines(git(folder, ['diff', '--name-only', '--diff-filter=U']));
    } catch {
      // Listing is best-effort; undoing below is not.
    }
    let undone = true;
    if (operationInProgress(folder)) {
      try {
        git(folder, ['merge', '--abort']);
      } catch {
        undone = false;
      }
    }
    if (undone) {
      try {
        undone = git(folder, ['rev-parse', 'HEAD']) === before && (ownerFolderChanges(folder) ?? ['?']).length === 0;
      } catch {
        undone = false;
      }
    }
    const tail = undone
      ? '내 폴더는 누르기 전 그대로예요.'
      : '되돌리기가 끝까지 되지 않았을 수 있어요 — 내 폴더를 확인해 주세요.';
    if (conflictFiles.length > 0) {
      return {
        status: 409,
        result: {
          ok: false,
          reason: 'conflict',
          message: `내 폴더와 작업 결과가 같은 곳을 서로 다르게 고쳐서(충돌) 합치지 못했어요. ${tail} 겹친 파일을 직접 맞추거나, 팀에게 내 폴더의 최신 내용에 맞춰 다시 맡겨 주세요.`,
          conflictFiles,
        },
      };
    }
    return {
      status: 409,
      result: { ok: false, reason: 'git', message: `git이 합치지 못했어요. ${tail} · ${(err as Error).message}` },
    };
  }

  let fileCount = 0;
  try {
    fileCount = lines(git(folder, ['diff', '--name-only', before, 'HEAD'])).length;
  } catch {
    // Only for the message.
  }
  const landedIds = markLandedChain(task, ready.source, folder);
  tidyAfterLanding(task, landedIds);
  console.log(
    `[land] 작업 ${task.id.slice(0, 8)}: ${ready.sourceBranch} → ${target} (${fastForward ? '앞으로 당김' : '합치기 커밋'}, 파일 ${fileCount}개)`,
  );
  return {
    status: 200,
    result: { ok: true, alreadyMerged: false, fastForward, targetBranch: target, fileCount, landedTaskIds: landedIds },
  };
}

/**
 * After a PR was merged on GitHub: bring that branch into the owner's folder
 * (`git pull --ff-only`, done as fetch + fast-forward so the token travels in
 * the URL for this one command and nothing asks for a password). Only when the
 * folder is clean and is on that very branch; otherwise it says why and leaves
 * the folder alone. Never throws.
 */
export function pullAfterRemoteMerge(params: {
  folder: string;
  /** The branch the PR was merged into (the repository's default branch). */
  branch: string;
  /** Where to fetch from; carries the token for a GitHub repository. */
  url: string;
  /** Text to hide from any message (the token). */
  secret?: string;
}): LocalSyncOutcome {
  const { folder, branch, url, secret } = params;
  const later = `정리한 뒤 Claude Code에 “git pull 해 줘”라고 하면 들어와요.`;
  try {
    if (!existsSync(folder)) return { pulled: false, message: '내 폴더를 찾지 못해서 가져오지 않았어요.' };
    if (folderBusyWithSharedTask(folder)) {
      return { pulled: false, message: `같은 폴더에서 다른 작업이 일하는 중이라 내 폴더로는 아직 가져오지 않았어요. 그 작업이 끝난 뒤 Claude Code에 “git pull 해 줘”라고 하면 들어와요.` };
    }
    if (operationInProgress(folder)) {
      return { pulled: false, message: `내 폴더에 하다 만 git 작업이 있어서 가져오지 않았어요. ${later}` };
    }
    const current = currentBranch(folder);
    if (current !== branch) {
      return {
        pulled: false,
        message: current
          ? `내 폴더가 지금 「${current}」 가지에 있어서 가져오지 않았어요. 「${branch}」 가지로 돌아가서 git pull 하면 들어와요.`
          : `내 폴더가 어느 가지에도 있지 않아서 가져오지 않았어요. 「${branch}」 가지로 돌아가서 git pull 하면 들어와요.`,
      };
    }
    const dirty = ownerFolderChanges(folder);
    if (dirty === null) return { pulled: false, message: '내 폴더의 상태를 확인하지 못해서 가져오지 않았어요.' };
    if (dirty.length > 0) {
      return { pulled: false, message: `내 폴더에 저장하지 않은 변경이 있어서 아직 가져오지 않았어요. ${later}` };
    }

    const tracking = `refs/remotes/origin/${branch}`;
    // The address holds the token, so GitHub is read from outside the folder
    // and the folder then takes the result from there (see withDetachedRepo).
    const head = git(folder, ['rev-parse', 'HEAD']);
    withDetachedRepo(folder, (repo, flags) => {
      // What the folder already has, so only the new part is downloaded.
      git(repo, [...flags, 'update-ref', 'refs/heads/have', head], { own: true });
      git(repo, [...flags, 'fetch', '--no-tags', url, `+refs/heads/${branch}:refs/heads/fetched`], { redact: secret, own: true });
      git(folder, ['fetch', '--no-tags', repo, `+refs/heads/fetched:${tracking}`], { alsoRead: [repo] });
    });
    if (isAncestor(folder, tracking, 'HEAD')) return { pulled: true, message: '내 폴더에도 이미 들어와 있어요.' };
    if (!isAncestor(folder, 'HEAD', tracking)) {
      return {
        pulled: false,
        message: `내 폴더의 「${branch}」에 GitHub에 없는 커밋이 있어서 자동으로 가져오지 않았어요. Claude Code에 “git pull 해 줘”라고 하면 합쳐 줘요.`,
      };
    }
    const settings = incomingSettings(folder, tracking);
    if (settings.length > 0) {
      return { pulled: false, message: `${settingsNotice(settings)} 내용을 확인한 뒤 git pull 하면 들어와요.` };
    }
    git(folder, ['merge', '--ff-only', tracking]);
    return { pulled: true, message: `내 폴더(「${branch}」)에도 가져왔어요.` };
  } catch (err) {
    let detail = errorMessage(err);
    if (secret) detail = detail.split(secret).join('***');
    return { pulled: false, message: `GitHub에서 내 폴더로 가져오지 못했어요 (${detail}). 나중에 git pull 하면 들어와요.` };
  }
}
