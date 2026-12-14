import { config as loadDotenv, parse as parseDotenv } from 'dotenv';
import { readFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModelIdMap } from '@aiteam/shared';

// The server runs with cwd = packages/server, but .env lives at the monorepo
// root, so plain `dotenv/config` (which reads ./.env) never finds it. Resolve
// the root explicitly from this file's location, then fall back to cwd.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const serverRoot = join(repoRoot, 'packages', 'server');
const envFile = join(repoRoot, '.env');
loadDotenv({ path: envFile });
loadDotenv();

/** `path` without relative entries (they mean "whatever folder you are in") and without anything under `ownRoot`. */
export function safeSearchPath(path: string, ownRoot: string): string {
  const own = (entry: string) => entry === ownRoot || entry.startsWith(ownRoot + sep);
  const kept = path.split(delimiter).filter((entry) => isAbsolute(entry) && !own(resolve(entry)));
  // An empty PATH means the current folder again.
  return kept.join(delimiter) || '/usr/bin:/bin:/usr/sbin:/sbin';
}

// `pnpm exec`, which starts this server, puts `./node_modules/.bin` and this
// program's own bin folder in front of PATH, and everything started from here
// would inherit them: a program started by name inside a project would be the
// project's own file, outside the sandbox, and a project's `tsc` would be this
// program's, which the sandbox does not let it read.
if (process.env.PATH !== undefined) process.env.PATH = safeSearchPath(process.env.PATH, repoRoot);

function requireEnvNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (Number.isNaN(parsed)) {
    throw new Error(`Env var ${name} must be a number, got "${raw}"`);
  }
  return parsed;
}

// Each provider is checked when selected. A Codex-only install must be able
// to start without a Claude credential; Claude Code may also use its own
// supported CLI login instead of an environment OAuth token.

// If ANTHROPIC_API_KEY is also present in the environment, the SDK prefers
// it over the OAuth token and silently switches to metered API billing — so
// it must be removed before any query() call is made. Confirmed via spike:
// deleting this is what makes Pro-subscription auth actually take effect.
delete process.env.ANTHROPIC_API_KEY;

/**
 * GitHub token for pushing branches / opening PRs — optional, and handled
 * like a live grenade.
 *
 * Read once here and DELETED from process.env immediately. The Claude Agent
 * SDK spawns agent sessions that inherit this process's environment, and those
 * sessions run Bash unattended all night; a push token sitting in their env is
 * one prompt injection away from touching every repo the owner owns. Only the
 * orchestrator (git/github.ts) ever sees this value, and `git push` stays on
 * the Bash denylist so agents cannot use it even if they somehow got it.
 */
// An empty value (GITHUB_TOKEN= on a verification server) means "no GitHub", not
// a token: with `??` it counted as configured and githubEnabled() said yes.
const githubToken = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim() || null;
delete process.env.GITHUB_TOKEN;
delete process.env.GH_TOKEN;

/** Model ids are loaded from env so they can be swapped without code changes. */
const models: ModelIdMap = {
  haiku: process.env.MODEL_HAIKU ?? 'claude-haiku-5-5',
  sonnet: process.env.MODEL_SONNET ?? 'claude-sonnet-5-5',
  opus: process.env.MODEL_OPUS ?? 'claude-opus-5-5',
};

// Model policy, checked at boot so a bad .env fails loudly at startup
// instead of silently mid-run at 3am: Fable is never allowed — it is not
// part of this subscription's plan models, and running it would bill.
for (const [tierName, id] of Object.entries(models)) {
  if (/fable/i.test(id)) {
    throw new Error(
      `MODEL_${tierName.toUpperCase()}="${id}" looks like a Fable model — ` +
        'policy forbids Fable entirely (opus/sonnet only). Fix .env and restart.',
    );
  }
}

export const config = {
  /**
   * Deliberately not re-exporting the raw token value here (it already lives
   * in process.env, which is what the Agent SDK subprocess reads) — this
   * boolean-only flag avoids the secret ever flowing through a `config`
   * object that some future code might log or serialize wholesale.
   */
  hasClaudeCodeOAuthToken: Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN),
  port: requireEnvNumber('PORT', 8787),
  webPort: requireEnvNumber('WEB_PORT', 5173),
  // Anchored to the server package rather than the working directory, which is
  // where every launcher (pnpm dev, the launchd service, aiteam start) already
  // runs it — so nothing moves, but a launch from anywhere else can no longer
  // quietly start over on a fresh, empty database.
  dbPath: process.env.DB_PATH ?? join(serverRoot, 'data', 'aiteam.db'),
  defaultTokenBudget: requireEnvNumber('DEFAULT_TOKEN_BUDGET', 200_000),
  /**
   * Ceiling on what the assistant may spend per rate-limit window (M22).
   *
   * Every question is a model call booked against the same window the queue
   * draws from, and the queue is the reason this app exists — waking up to
   * "밤새 아무것도 못 했어요, 대신 채팅은 많이 했어요" would be the worst
   * possible trade. The burst limiter already stops a runaway from asking 500
   * times a minute, but it counts *questions*, and questions are not all the
   * same size; only tokens are.
   *
   * One task's default budget is the line: whatever goes wrong with the
   * assistant, at most one task's worth of the window is lost, and the rest of
   * the night still belongs to the work.
   */
  assistantWindowTokenBudget: requireEnvNumber(
    'ASSISTANT_TOKEN_BUDGET',
    requireEnvNumber('DEFAULT_TOKEN_BUDGET', 200_000),
  ),
  /**
   * How many DISTINCT workspaces the scheduler may run at once (M12).
   *
   * Previously hardcoded to 1 system-wide via db/runs.findActiveRun() — a
   * queue with three real projects in it made progress on exactly one of
   * them at a time no matter how much idle quota was left. Two is the new
   * default: enough to make real multi-project use meaningfully faster
   * without spending through the shared account-wide rate-limit window
   * dramatically faster than before. Never lets two tasks share one
   * workspace concurrently regardless of this number — that's a git-commit
   * race, not a throughput question — see scheduler/index.ts.
   */
  maxConcurrentRuns: requireEnvNumber('MAX_CONCURRENT_RUNS', 2),
  /**
   * Idle-time craft study (M16, see study/index.ts). Off unless AITEAM_STUDY=1
   * (M60). It was on by default, and one real install's log held 161 study
   * sessions against 87 pipeline sessions — more of the shared usage window
   * went to studying than to the work it was meant to help. The loop only
   * ever runs when the queue is completely empty.
   */
  studyEnabled: process.env.AITEAM_STUDY?.trim() === '1',
  /**
   * Minimum gap between two study sessions. Six hours means at most four
   * short sessions a day across the whole team — noticeable growth, nowhere
   * near enough spend to matter against a rate-limit window.
   */
  studyIntervalMs: requireEnvNumber('STUDY_INTERVAL_HOURS', 6) * 60 * 60_000,
  /**
   * Stop studying once nobody has touched the queue for this long (M47).
   *
   * Studying exists to make the *next* task better, and it spends the same
   * usage window as the owner's own Claude Code sessions. One real install
   * went two months without a single new task and studied four times a day
   * the whole time — 160 sessions that nothing ever read. The first task the
   * owner queues brings it back.
   */
  studyDormantMs: requireEnvNumber('STUDY_DORMANT_DAYS', 7) * 24 * 60 * 60_000,
  /**
   * 놀 때 폴더 건강검진 (M59, see health/index.ts): with the queue empty, the
   * server runs one folder's tests (and `typecheck` script) itself and files
   * only what is broken as a suggestion. No model call — zero tokens. On by
   * default; off with AITEAM_HEALTH_CHECK=0.
   */
  healthCheckEnabled: process.env.AITEAM_HEALTH_CHECK?.trim() !== '0',
  /** The same folder is checked at most this often (HEALTH_CHECK_INTERVAL_HOURS, default 12). */
  healthCheckIntervalMs: requireEnvNumber('HEALTH_CHECK_INTERVAL_HOURS', 12) * 60 * 60_000,
  /**
   * How long the queue must have been still — no task moved, and the server
   * not just started — before a check begins (HEALTH_CHECK_IDLE_MINUTES,
   * default 10). Right after a task ends is when its follow-up gets queued.
   */
  healthCheckIdleMs: requireEnvNumber('HEALTH_CHECK_IDLE_MINUTES', 10) * 60_000,
  /**
   * Temporary single-workspace default until M7 adds a real task queue with
   * per-task workspace selection (see PLAN-DELTA-real-files.md section 7).
   * Every HTTP-triggered run currently targets this one directory. It must
   * already be an existing git repository — the pipeline scopes every
   * agentic session's file access to it via `cwd` + `acceptEdits`.
   */
  workspacePath: process.env.WORKSPACE_PATH ?? join(process.cwd(), 'workspace'),
  models,
  /** Whether branch push / PR creation is available. The token itself is NOT here — see getGithubToken(). */
  hasGithubToken: githubToken != null && githubToken.length > 0,
};

export type Config = typeof config;

/**
 * The GitHub token, for the orchestrator only. Kept out of `config` for the
 * same reason as the OAuth token: a config object can be logged or serialized
 * wholesale by accident, and this one can write to the owner's repositories.
 */
export function getGithubToken(): string | null {
  return githubToken;
}

/**
 * Re-reads CLAUDE_CODE_OAUTH_TOKEN from .env after the owner replaced it, so
 * fixing an expired login doesn't need a server restart.
 *
 * Parses the file instead of re-running dotenv on purpose: a full reload would
 * put GITHUB_TOKEN back into process.env, where every agent session inherits
 * it — the exact thing the deletion above exists to prevent. Only the one key
 * the Agent SDK needs is touched. Returns true when a token was found.
 */
export function reloadOAuthToken(): boolean {
  try {
    const token = parseDotenv(readFileSync(envFile)).CLAUDE_CODE_OAUTH_TOKEN;
    if (!token) return false;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = token;
    return true;
  } catch {
    return false;
  }
}
