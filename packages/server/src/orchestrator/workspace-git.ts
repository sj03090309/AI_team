import { execFileSync } from 'node:child_process';
import { looksLikeSecretPath } from '../security/secret-paths.js';

/**
 * Git plumbing for the per-stage workspace checkpoints.
 *
 * Split out of pipeline.ts so it can be exercised directly: pipeline.ts pulls
 * in config (which requires a live OAuth token at import time) and the Agent
 * SDK, neither of which a git-behavior test should need. secret-paths.js has
 * zero dependencies of its own, so importing it here doesn't compromise that.
 */

export const GIT_COMMIT_AUTHOR = ['-c', 'user.name=AITeam Bot', '-c', 'user.email=aiteam-bot@localhost'];

/**
 * execFileSync defaults to a 1 MiB maxBuffer and throws ENOBUFS the moment a
 * command exceeds it. `git diff` blows past that easily — a scaffolded project,
 * a committed lockfile, any generated output — and because the diff is taken
 * *after* the stage's work is committed, the throw failed a run whose work had
 * already succeeded. Reproduced at ~3 MB. Give git room instead.
 */
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

export function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    maxBuffer: GIT_MAX_BUFFER,
  }).trim();
}

/**
 * Cap for the patch text stored in a diff artifact. The patch is persisted in
 * SQLite and re-sent to every browser on load, so it can't be unbounded; the
 * git commit is the authoritative record and the UI only ever shows it in a
 * small scroll box.
 *
 * Deliberately far above SMALL_DIFF_AUTO_APPROVE_LINES (25) worth of lines:
 * the review/QA auto-approve check counts changed lines in this string, and a
 * cap tight enough to matter there could make a huge change look small enough
 * to skip review. 256k chars is thousands of lines, so that can never happen.
 */
export const MAX_PATCH_CHARS = 256_000;

export function gitHeadSha(cwd: string): string {
  return git(cwd, ['rev-parse', 'HEAD']);
}

export function gitHasChanges(cwd: string): boolean {
  return git(cwd, ['status', '--porcelain']).length > 0;
}

/**
 * Validates the workspace is usable as a git checkpoint target and returns
 * its current HEAD sha. A freshly `git init`'d repo has no commits yet (HEAD
 * doesn't resolve) — in that case an empty root commit is created so every
 * stage always has a valid baseSha to diff against. Throws if `cwd` isn't a
 * git repository at all.
 */
export function ensureGitWorkspace(cwd: string): string {
  try {
    return gitHeadSha(cwd);
  } catch {
    git(cwd, [...GIT_COMMIT_AUTHOR, 'commit', '--allow-empty', '-m', '[init] empty root commit']);
    return gitHeadSha(cwd);
  }
}

/**
 * Stages and commits all current changes, if any. No-op (no commit) when the
 * workspace is already clean.
 *
 * Backstop, not the primary defense: engine/claude-agent.ts's tool guard
 * already refuses to let an agent read or write a credential-looking file
 * directly. This catches the case that guard can't — a secret file that was
 * already sitting untracked in the workspace before the run started (nobody
 * "touched" it through a guarded tool call, so that guard never saw it), which
 * `git add -A` would otherwise sweep into history right along with everything
 * else the moment the workspace isn't already set up to .gitignore it.
 */
export function gitCheckpoint(cwd: string, message: string): { committed: boolean } {
  if (!gitHasChanges(cwd)) return { committed: false };
  git(cwd, ['add', '-A']);

  const staged = git(cwd, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean);
  const secretPaths = staged.filter(looksLikeSecretPath);
  if (secretPaths.length > 0) {
    git(cwd, ['reset', '--', ...secretPaths]);
    console.warn(
      `[workspace-git] excluded from commit (looks like a credential file, stays on disk untracked): ${secretPaths.join(', ')}`,
    );
    if (secretPaths.length === staged.length) {
      // Everything staged was a secret — nothing left to commit. The file(s)
      // still exist on disk; they're just never part of a diff artifact.
      return { committed: false };
    }
  }

  git(cwd, [...GIT_COMMIT_AUTHOR, 'commit', '-m', message]);
  return { committed: true };
}

export function gitDiff(
  cwd: string,
  baseSha: string,
  headSha: string,
): { filesChanged: string[]; patch: string } {
  if (baseSha === headSha) return { filesChanged: [], patch: '' };
  const filesChanged = git(cwd, ['diff', '--name-only', `${baseSha}..${headSha}`])
    .split('\n')
    .filter(Boolean);
  const full = git(cwd, ['diff', `${baseSha}..${headSha}`]);
  // The file list stays complete — it's small and it's what people actually
  // read. Only the patch body is trimmed, and it says so.
  const patch =
    full.length > MAX_PATCH_CHARS
      ? `${full.slice(0, MAX_PATCH_CHARS)}\n\n… 변경이 너무 커서 여기까지만 저장했어요. 전체 내용은 git 커밋 ${headSha.slice(0, 7)} 에 그대로 있어요.`
      : full;
  return { filesChanged, patch };
}

// --- M55-⑦ rollback helpers ---------------------------------------------------
// Reverts only: nothing below resets, rewrites history or forces anything.

/** True when `sha` is part of the checked-out branch's history. An unknown object counts as "no". */
export function gitIsAncestorOfHead(cwd: string, sha: string): boolean {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], { cwd, stdio: 'ignore' });
    return true;
  } catch (err) {
    const status = (err as { status?: number | null }).status;
    // 1 = "not an ancestor", 128 = "no such commit". Anything else (git missing,
    // folder gone) is a real failure the caller should see.
    if (status === 1 || status === 128) return false;
    throw err;
  }
}

/** The commit a local branch points at, or null when there is no such branch (M59-E). */
export function gitBranchTip(cwd: string, branch: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

/** Full shas of commits that a `git revert` already undid in the current branch (newest 1000 reverts). */
export function gitRevertedShas(cwd: string): string[] {
  const out = git(cwd, ['log', '--format=%B%x00', '--grep=^This reverts commit ', '-n', '1000', 'HEAD']);
  return [...out.matchAll(/This reverts commit ([0-9a-f]{7,40})/g)].map((m) => m[1]);
}

export interface LoggedCommit {
  sha: string;
  /** Committer time, unix seconds. */
  at: number;
  subject: string;
}

/** The newest `limit` commits of the current branch, newest first. */
export function gitRecentCommits(cwd: string, limit = 2000): LoggedCommit[] {
  const out = git(cwd, ['log', '--format=%H%x1f%ct%x1f%s', '-n', String(limit), 'HEAD']);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, at, subject] = line.split('\x1f');
      return { sha, at: Number(at), subject: subject ?? '' };
    });
}

/** Never let a stuck revert (a signing prompt, a lock) hold the server forever. */
const GIT_REVERT_TIMEOUT_MS = 120_000;

/**
 * `git revert --no-edit <sha>` — a new commit that undoes that one. On any
 * failure (a conflict, an empty result, a signing problem) the half-done revert
 * is aborted so the folder is back exactly as it was before this call.
 */
export function gitRevert(cwd: string, sha: string): { ok: true } | { ok: false; error: string } {
  try {
    execFileSync('git', [...GIT_COMMIT_AUTHOR, 'revert', '--no-edit', sha], {
      cwd,
      encoding: 'utf-8',
      maxBuffer: GIT_MAX_BUFFER,
      timeout: GIT_REVERT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true };
  } catch (err) {
    const e = err as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
    let detail = String(e.stderr ?? '').trim() || String(e.stdout ?? '').trim() || e.message || String(err);
    try {
      git(cwd, ['revert', '--abort']);
    } catch (abortErr) {
      // "no revert in progress" is the normal answer when git refused before
      // starting. Only a folder that is STILL dirty afterwards needs saying.
      if (gitHasChanges(cwd)) {
        detail += ` (되돌리기 취소도 실패했어요: ${abortErr instanceof Error ? abortErr.message : String(abortErr)})`;
      }
    }
    return { ok: false, error: detail.split('\n').slice(0, 6).join(' ').slice(0, 400) };
  }
}
