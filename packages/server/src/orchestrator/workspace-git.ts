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

const GIT_COMMIT_AUTHOR = ['-c', 'user.name=AITeam Bot', '-c', 'user.email=aiteam-bot@localhost'];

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
