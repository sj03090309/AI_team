import { getGithubToken } from '../config.js';
import { withDetachedRepo } from './detached.js';
import { GIT_MAX_BUFFER, gitErrorOutput, runGit, shortGitOutput } from './exec.js';

/**
 * Branch push + PR creation, run by the ORCHESTRATOR only.
 *
 * Agents never touch any of this: `git push` stays denied in their Bash guard
 * and the token is deleted from process.env at boot, so an agent session
 * cannot reach it even by reading its own environment. Everything here runs
 * in the server process, after a stage has finished, with the token supplied
 * per-command and never written to disk.
 *
 * Policy, deliberately narrow:
 * - push only to a generated `aiteam/...` branch, never to the default branch
 * - open a PR and stop; merging is a human click (see mergePullRequest)
 */

const API = 'https://api.github.com';

export interface RepoRef {
  owner: string;
  repo: string;
}

/** Parses `origin` into owner/repo, or null when there's no GitHub remote. */
export function parseOrigin(cwd: string): RepoRef | null {
  try {
    const url = runGit(cwd, ['remote', 'get-url', 'origin']);
    const m = /github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/.exec(url);
    return m ? { owner: m[1], repo: m[2] } : null;
  } catch {
    return null;
  }
}

/** Remote's default branch (main/master/…), needed as the PR base. */
export async function getDefaultBranch(ref: RepoRef, token: string): Promise<string> {
  const res = await fetch(`${API}/repos/${ref.owner}/${ref.repo}`, {
    headers: ghHeaders(token),
  });
  if (!res.ok) throw new Error(`저장소 정보를 못 읽었어요 (HTTP ${res.status})`);
  const body = (await res.json()) as { default_branch?: string };
  return body.default_branch ?? 'main';
}

function ghHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'aiteam-runner',
  };
}

/** `aiteam/제목-slug-abc1234` — namespaced so it never collides with human branches. */
export function branchNameFor(title: string, runId: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `aiteam/${slug || 'task'}-${runId.slice(0, 7)}`;
}

/**
 * Pushes the workspace's current HEAD to `branch` on origin.
 *
 * The token is passed inline in the remote URL for this one command instead of
 * being stored in git config or a credential helper — nothing persists on disk
 * afterwards, so a later `git push` by a human (or an agent that somehow got
 * shell access) has no saved credential to reuse.
 *
 * The command runs away from the folder (see withDetachedRepo), so the folder's
 * own hooks, `pre-push` included, do not run for this push.
 */
export function pushBranch(
  cwd: string,
  ref: RepoRef,
  branch: string,
  token: string,
  /** Commit to publish; defaults to HEAD. A later run may have committed on top since. */
  commit = 'HEAD',
): void {
  const authUrl = `https://x-access-token:${token}@github.com/${ref.owner}/${ref.repo}.git`;
  // `<commit>:refs/heads/<branch>` pushes without switching branches locally —
  // the workspace stays exactly as the agents left it.
  try {
    const sha = runGit(cwd, ['rev-parse', '--verify', `${commit}^{commit}`], { stderr: 'capture' });
    withDetachedRepo(cwd, (repo, flags) =>
      runGit(repo, [...flags, 'push', '--force-with-lease', authUrl, `${sha}:refs/heads/${branch}`], {
        own: true,
        stderr: 'capture',
        maxBuffer: GIT_MAX_BUFFER,
      }),
    );
  } catch (err) {
    // git's error repeats the whole command, token included, and this message
    // reaches the screen and the log. No `cause`: the original holds it too.
    // Masked before shortening, so the cut can't leave half a token behind.
    throw new Error(`git push 실패: ${shortGitOutput(gitErrorOutput(err).replaceAll(token, '***'))}`);
  }
}

/**
 * Where to fetch a GitHub repository from after a merge (M59-E), the token
 * inline for that one command like pushBranch. Tests set
 * AITEAM_TEST_GITHUB_GIT_URL to a local repository so no test reaches GitHub.
 */
export function githubFetchUrl(ref: RepoRef, token: string): string {
  const testUrl = process.env.AITEAM_TEST_GITHUB_GIT_URL;
  if (testUrl) return testUrl;
  return `https://x-access-token:${token}@github.com/${ref.owner}/${ref.repo}.git`;
}

export interface PullRequest {
  number: number;
  url: string;
}

export async function createPullRequest(
  ref: RepoRef,
  token: string,
  input: { head: string; base: string; title: string; body: string },
): Promise<PullRequest> {
  const res = await fetch(`${API}/repos/${ref.owner}/${ref.repo}/pulls`, {
    method: 'POST',
    headers: { ...ghHeaders(token), 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (res.status === 422) {
    // Most common cause: a PR for this head already exists — reuse it.
    const existing = await findOpenPr(ref, token, input.head);
    if (existing) return existing;
  }
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`PR 생성 실패 (HTTP ${res.status}): ${detail.slice(0, 200)}`);
  }
  const body = (await res.json()) as { number: number; html_url: string };
  return { number: body.number, url: body.html_url };
}

async function findOpenPr(ref: RepoRef, token: string, head: string): Promise<PullRequest | null> {
  const res = await fetch(
    `${API}/repos/${ref.owner}/${ref.repo}/pulls?state=open&head=${ref.owner}:${head}`,
    { headers: ghHeaders(token) },
  );
  if (!res.ok) return null;
  const list = (await res.json()) as Array<{ number: number; html_url: string }>;
  return list[0] ? { number: list[0].number, url: list[0].html_url } : null;
}

/**
 * Whether this PR has already been landed on GitHub (M34).
 *
 * The local record and GitHub can disagree, and did: before the merge route
 * wrote anything down, every successful merge left a row still saying "open".
 * Those rows exist in real databases now, and re-merging a closed PR just
 * returns an error the owner can do nothing about. Asking first turns that
 * dead end into "aleady done — noted", and the local record catches up.
 *
 * Returns null when the question can't be answered (network, permissions);
 * the caller then proceeds with the normal merge attempt rather than guessing.
 */
export async function isPullRequestMerged(
  ref: RepoRef,
  token: string,
  prNumber: number,
): Promise<boolean | null> {
  try {
    const res = await fetch(`${API}/repos/${ref.owner}/${ref.repo}/pulls/${prNumber}`, {
      headers: ghHeaders(token),
    });
    if (!res.ok) return null;
    const pr = (await res.json()) as { merged?: boolean };
    return pr.merged === true;
  } catch {
    return null;
  }
}

/**
 * Merge methods in order of preference — see mergePullRequest.
 * Exported for tests.
 */
export const MERGE_METHODS = ['merge', 'rebase', 'squash'] as const;

/**
 * Merges a PR — the one-click "이제 올려줘" the owner asked for.
 *
 * Only ever called from an explicit HTTP request the owner triggers in the UI;
 * nothing in the pipeline calls this.
 *
 * A real merge commit first, not a squash. The agents commit straight onto the
 * branch the owner has checked out, and the PR carries those same commits. A
 * squash lands *different* commits on GitHub, so the owner's local branch and
 * origin diverged after every merge — `git pull` stopped fast-forwarding, and
 * the next task's PR, cut from the same local history, re-proposed the
 * previous task's changes on top of their squashed copy. A merge commit keeps
 * the local commits as they are, so pulling afterwards is a plain
 * fast-forward. Repositories that forbid merge commits answer 405, and the
 * next method is tried.
 */
export async function mergePullRequest(
  ref: RepoRef,
  token: string,
  prNumber: number,
  commitTitle: string,
): Promise<void> {
  let lastError = '';
  for (const method of MERGE_METHODS) {
    const res = await fetch(`${API}/repos/${ref.owner}/${ref.repo}/pulls/${prNumber}/merge`, {
      method: 'PUT',
      headers: { ...ghHeaders(token), 'content-type': 'application/json' },
      body: JSON.stringify({ merge_method: method, commit_title: commitTitle }),
    });
    if (res.ok) return;
    const detail = await res.text();
    lastError = `머지 실패 (HTTP ${res.status}): ${detail.slice(0, 200)}`;
    // 405 = this method isn't allowed in this repo; anything else (conflict,
    // permissions, checks pending) won't be fixed by trying another method.
    if (res.status !== 405) break;
  }
  throw new Error(lastError);
}

/**
 * Deletes a branch on the remote. Best-effort by design.
 *
 * Only ever called right after mergePullRequest() succeeded, so the commits
 * this branch pointed at are already on the default branch and nothing is
 * lost. Without it every run leaves its `aiteam/...` branch behind forever
 * (branchNameFor() mints a new one per run id), so a repo used nightly
 * accumulates a branch per task with no way to tidy up from the UI.
 *
 * Never throws: the merge is what the owner actually asked for and it has
 * already happened by this point — failing the request over housekeeping
 * would report a successful merge as an error.
 */
export async function deleteBranch(ref: RepoRef, token: string, branch: string): Promise<void> {
  try {
    const res = await fetch(
      `${API}/repos/${ref.owner}/${ref.repo}/git/refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`,
      { method: 'DELETE', headers: ghHeaders(token) },
    );
    // 422 is the normal "already gone" answer when the repo has
    // auto-delete-on-merge enabled, so it is not worth a warning.
    if (!res.ok && res.status !== 422 && res.status !== 404) {
      console.warn(`[github] 머지된 브랜치 "${branch}" 정리 실패 (HTTP ${res.status}) — 수동으로 지워도 됩니다`);
    }
  } catch (err) {
    console.warn(`[github] 머지된 브랜치 "${branch}" 정리 실패: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** True when a token is configured; callers skip the whole flow otherwise. */
export function githubEnabled(): boolean {
  return getGithubToken() != null;
}
