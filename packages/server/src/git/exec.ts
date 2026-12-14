import { execFileSync } from 'node:child_process';
import { withoutServerSecrets } from '../security/secret-env.js';

/**
 * The one place the server runs `git` synchronously.
 *
 * The callers want genuinely different things from the same command, so the
 * differences are options here rather than separate wrappers:
 * - `stderr`: by default git's stderr goes to the server log (execFileSync's
 *   own default). `'capture'` keeps it on the thrown error so the reason can be
 *   shown to the owner; `'ignore'` drops it for probes that are expected to fail.
 *   Either of those also closes stdin, so git can never wait on it.
 * - `maxBuffer`: execFileSync's 1 MiB default throws ENOBUFS on a large diff or
 *   status; callers that can see big output pass a larger one.
 * - `timeout`, `env`: for commands that must not hold the server or must not
 *   prompt/lock; `env` is added on top of the server's own environment, which
 *   is passed without its logins and keys (withoutServerSecrets).
 * - `trim`: stdout is trimmed unless a caller parses it byte-exact.
 *
 * A failing command throws execFileSync's own error (status, stderr, stdout on
 * it); shaping that into a message is the caller's choice — see gitErrorOutput.
 */

export interface GitRunOptions {
  stderr?: 'log' | 'capture' | 'ignore';
  maxBuffer?: number;
  timeout?: number;
  env?: Record<string, string>;
  /** Default true. */
  trim?: boolean;
}

/** For callers whose output (worktree lists, status of a big checkout) can pass 1 MiB. */
export const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export function runGit(cwd: string, args: string[], opts: GitRunOptions = {}): string {
  const out = execFileSync('git', args, {
    cwd,
    env: withoutServerSecrets({ ...process.env, ...opts.env }),
    encoding: 'utf-8',
    ...(opts.stderr && opts.stderr !== 'log'
      ? { stdio: ['ignore', 'pipe', opts.stderr === 'capture' ? 'pipe' : 'ignore'] as const }
      : {}),
    ...(opts.maxBuffer !== undefined ? { maxBuffer: opts.maxBuffer } : {}),
    ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
  });
  return opts.trim === false ? out : out.trim();
}

/**
 * What a failed git command said: its stderr, else its stdout, else the error
 * message. Untrimmed in length — see shortGitOutput for showing it.
 */
export function gitErrorOutput(err: unknown): string {
  const e = err as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
  return String(e.stderr ?? '').trim() || String(e.stdout ?? '').trim() || e.message || String(err);
}

/** First 6 lines on one line, at most 400 characters — enough to recognise the reason. */
export function shortGitOutput(detail: string): string {
  return detail.split('\n').slice(0, 6).join(' ').slice(0, 400);
}
