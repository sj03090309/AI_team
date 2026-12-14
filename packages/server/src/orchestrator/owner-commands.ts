import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { errorMessage } from '../errors.js';
import { watchNestedRepos } from '../security/nested-repos.js';
import { sandboxed } from '../security/sandbox.js';
import { withoutServerSecrets } from '../security/secret-env.js';

/**
 * M56 ⑥⑨: running the commands the owner saved for a folder (준비 명령,
 * 미리보기 명령) and the headless browser that photographs the preview.
 *
 * Owner-entered command lines go to the owner's own shell as-is — that is the
 * point, this is their machine and their project — but nothing else is ever
 * spliced into them: no task text, no agent output. Every process gets its own
 * process group so a timeout or a stop takes the whole tree down (a dev server
 * started through `pnpm dev` is three processes deep).
 *
 * Everything the pipeline needs from the OS goes through ProcDeps, so tests can
 * swap it out and never start a shell, a server or a browser.
 */

export interface ProcResult {
  /** Exit code, null when killed by a signal or never started. */
  code: number | null;
  timedOut: boolean;
  /** The last few KB of stdout+stderr, interleaved. */
  output: string;
  /** Set when the process could not be started at all (e.g. ENOENT). */
  error?: string;
}

export interface BackgroundProc {
  /** True once the started process itself has exited. */
  exited(): boolean;
  output(): string;
  /** Kills the whole process group and waits (bounded) for it to go. */
  stop(): Promise<void>;
}

/** Extras for runShell (M59 test gate): stop on request, and a trimmed environment. */
export interface RunShellOptions {
  /** Aborting kills the whole process group, like a timeout does. */
  signal?: AbortSignal;
  /** Environment for the command; process.env when omitted. */
  env?: NodeJS.ProcessEnv;
}

export interface ProcDeps {
  /** Runs a command line in the owner's shell. Never rejects. */
  runShell(command: string, cwd: string, timeoutMs: number, options?: RunShellOptions): Promise<ProcResult>;
  /** Starts a long-running command line in the owner's shell. */
  startShell(command: string, cwd: string): BackgroundProc;
  /** Runs a program directly (no shell). Never rejects. */
  runFile(file: string, args: string[], timeoutMs: number): Promise<ProcResult>;
  /** True when anything answers HTTP at `url` (any status). */
  probe(url: string): Promise<boolean>;
  exists(path: string): boolean;
  sleep(ms: number): Promise<void>;
}

const OUTPUT_KEEP_CHARS = 16_000;
/** After SIGTERM, how long a process tree gets before SIGKILL. */
const KILL_GRACE_MS = 3_000;

/** The owner's login shell, so PATH matches their terminal (homebrew, nvm, pnpm…). */
function ownerShell(): { file: string; args: (command: string) => string[] } {
  const file = process.env.SHELL && existsSync(process.env.SHELL) ? process.env.SHELL : '/bin/sh';
  return { file, args: (command) => ['-lc', command] };
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // Already gone (ESRCH), or never got a group — try the process itself.
    try {
      child.kill(signal);
    } catch {
      /* nothing left to kill */
    }
  }
}

/** watchNestedRepos() around one of these commands; a failure is only worth a warning here. */
function guardRepos(cwd: string): () => void {
  const sweep = watchNestedRepos(cwd);
  return () => {
    try {
      sweep();
    } catch (err) {
      console.warn(`[sandbox] 안쪽 git 저장소를 치우지 못했어요 (${cwd}): ${errorMessage(err)}`);
    }
  };
}

/** Previews still running — killed if the server itself exits, so none outlives it. */
const liveGroups = new Set<ChildProcess>();
let exitHookInstalled = false;
function track(child: ChildProcess): void {
  liveGroups.add(child);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const c of liveGroups) killGroup(c, 'SIGKILL');
  });
}

function spawnGroup(file: string, args: string[], cwd: string | undefined, env: NodeJS.ProcessEnv = process.env) {
  const child = spawn(file, args, {
    cwd,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Setup and preview commands run the folder's own scripts.
    env: withoutServerSecrets(env),
  });
  let output = '';
  const append = (chunk: Buffer) => {
    output += chunk.toString('utf8');
    if (output.length > OUTPUT_KEEP_CHARS * 2) output = output.slice(-OUTPUT_KEEP_CHARS);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  return { child, output: () => output.slice(-OUTPUT_KEEP_CHARS) };
}

function runToEnd(
  file: string,
  args: string[],
  cwd: string | undefined,
  timeoutMs: number,
  options: RunShellOptions = {},
): Promise<ProcResult> {
  return new Promise((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let spawned: ReturnType<typeof spawnGroup>;
    try {
      spawned = spawnGroup(file, args, cwd, options.env);
    } catch (err) {
      resolvePromise({ code: null, timedOut: false, output: '', error: err instanceof Error ? err.message : String(err) });
      return;
    }
    const { child, output } = spawned;
    track(child);
    const timers: NodeJS.Timeout[] = [];
    const { signal } = options;
    const onAbort = () => {
      killGroup(child, 'SIGTERM');
      timers.push(setTimeout(() => killGroup(child, 'SIGKILL'), KILL_GRACE_MS));
      timers.push(setTimeout(() => finish({ code: null, timedOut, output: output() }), KILL_GRACE_MS + 2_000));
    };
    const finish = (result: ProcResult) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      signal?.removeEventListener('abort', onAbort);
      liveGroups.delete(child);
      // Anything the command left running in its group goes with it.
      killGroup(child, 'SIGKILL');
      resolvePromise(result);
    };
    child.once('error', (err) => finish({ code: null, timedOut, output: output(), error: err.message }));
    child.once('close', (code) => finish({ code, timedOut, output: output() }));
    // 'close' waits for the pipes; a grandchild holding them open must not hang us.
    child.once('exit', (code) => {
      timers.push(setTimeout(() => finish({ code, timedOut, output: output() }), 1_000));
    });
    timers.push(
      setTimeout(() => {
        timedOut = true;
        killGroup(child, 'SIGTERM');
        timers.push(setTimeout(() => killGroup(child, 'SIGKILL'), KILL_GRACE_MS));
        // Hard ceiling: whatever happens, the caller gets an answer.
        timers.push(setTimeout(() => finish({ code: null, timedOut: true, output: output() }), KILL_GRACE_MS + 2_000));
      }, timeoutMs),
    );
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export const realProcDeps: ProcDeps = {
  runShell(command, cwd, timeoutMs, options) {
    // The folder's own scripts run here, so they run inside the sandbox.
    const shell = ownerShell();
    const run = sandboxed(cwd, shell.file, shell.args(command));
    const sweep = guardRepos(cwd);
    return runToEnd(run.file, run.args, cwd, timeoutMs, { ...options, env: run.env(options?.env ?? process.env) }).finally(sweep);
  },

  startShell(command, cwd) {
    const shell = ownerShell();
    const run = sandboxed(cwd, shell.file, shell.args(command));
    const sweep = guardRepos(cwd);
    const { child, output } = spawnGroup(run.file, run.args, cwd, run.env(process.env));
    track(child);
    let exited = false;
    child.once('exit', () => {
      exited = true;
    });
    child.once('error', () => {
      exited = true;
    });
    return {
      exited: () => exited,
      output,
      async stop() {
        // Signal the group even when the leader is gone: `pnpm dev` can exit
        // and leave its vite child serving.
        killGroup(child, 'SIGTERM');
        const deadline = Date.now() + KILL_GRACE_MS;
        while (!exited && Date.now() < deadline) await sleep(100);
        killGroup(child, 'SIGKILL');
        liveGroups.delete(child);
        sweep();
      },
    };
  },

  runFile(file, args, timeoutMs) {
    return runToEnd(file, args, undefined, timeoutMs);
  },

  async probe(url) {
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(1_500) });
      await res.body?.cancel().catch(() => {});
      return true;
    } catch {
      return false;
    }
  },

  exists: existsSync,
  sleep,
};

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** The last `maxChars` of a command's output, trimmed, for a stop reason. */
export function outputTail(output: string, maxChars = 600): string {
  const trimmed = output.replace(/\r/g, '').trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `…${trimmed.slice(-maxChars).trimStart()}`;
}
