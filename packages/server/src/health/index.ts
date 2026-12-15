import { existsSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FOLDER_HEALTH_KIND_KO,
  FOLDER_HEALTH_KINDS,
  FOLDER_HEALTH_SOURCE,
  folderHealthStatusOf,
  formatTestDuration,
  type FolderHealthCheck,
  type FolderHealthKind,
  type TaskStatus,
} from '@aiteam/shared';
import { config } from '../config.js';
import { getBacklogItem, insertBacklogItem, listBacklog, updateBacklogStatus } from '../db/backlog.js';
import {
  getFolderHealth,
  lastHealthCheckTimes,
  saveFolderHealth,
  type FiledSuggestions,
  type FolderHealthRecord,
} from '../db/folder-health.js';
import { listRecentWorkspaces, listTasks } from '../db/tasks.js';
import { getWorkspaceSettings } from '../db/workspace-settings.js';
import { runGit } from '../git/exec.js';
import { outputTail, type ProcDeps } from '../orchestrator/owner-commands.js';
import {
  dependenciesNotInstalled,
  detectTestCommand,
  detectTypecheckCommand,
  realFolderReader,
  runTestCommand,
  type FolderReader,
} from '../orchestrator/test-gate.js';
import { isInside } from '../paths.js';

/**
 * M59 놀 때 폴더 건강검진 (idle-time folder health check).
 *
 * With nothing queued, the idea scout used to call a model to look for things
 * to build; one real install filed 79 ideas and the owner took none of them.
 * This takes that slot and costs no tokens at all: the server picks one of the
 * owner's folders, runs its tests — and its `typecheck` script, when
 * package.json has one — exactly the way the test gate does (same detection,
 * same environment with the server's keys taken out, same time limit), and
 * only files what is broken. A later check that passes closes that
 * suggestion again.
 *
 * It must never get in the owner's way:
 * - only folders the owner has given the team work in, one at a time, each at
 *   most every 12 hours (HEALTH_CHECK_INTERVAL_HOURS);
 * - never a folder with work waiting or running, never one that is not a git
 *   repository or has uncommitted changes (the owner may be in the middle of
 *   something), never this runner's own checkout;
 * - work queued for the folder mid-check stops the check on the spot;
 * - anything the run changed is written down ("검사하면서 파일이 바뀌었어요"),
 *   never reverted — reverting could throw away the owner's own edits.
 */

/** This repository — the runner checking itself would run its own test suite beside the live server. */
const SELF_ROOT = resolve(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..'));

/** How many of the most recently used folders are considered. */
const MAX_CANDIDATES = 50;
/** A folder that was skipped or interrupted is tried again after this long, not on the next tick. */
export const HEALTH_RETRY_MS = 60 * 60_000;
/** How often a running check looks for work queued in its folder. */
const WATCH_MS = 2_000;
const FOLDER_GONE = '검진하는 사이 폴더가 없어졌어요';
const NOT_INSTALLED = '패키지가 설치되지 않아 검사를 못 돌렸어요';
/** How much of the failing output goes into the suggestion (it becomes the task's prompt). */
const DETAIL_OUTPUT_CHARS = 2_500;
/** Background `git status` must never sit forever on a stuck repository. */
const GIT_TIMEOUT_MS = 30_000;

const ACTIVE_TASK: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['pending', 'paused', 'running']);

/**
 * This repository or one of its worktrees (their `.git` is a file pointing back
 * here). A separate repository that only happens to sit under this folder — its
 * own `.git` directory, like the test suite's temp folders under .test-tmp — is
 * not this program and is checked like any other.
 */
function isSelfRepository(path: string): boolean {
  if (!isInside(SELF_ROOT, path)) return false;
  if (path === SELF_ROOT) return true;
  try {
    return !statSync(join(path, '.git')).isDirectory();
  } catch {
    return true;
  }
}

/** The folder's name, as the owner sees it in the folder list. */
export function folderLabel(path: string): string {
  return basename(resolve(path)) || path;
}

// --- which folders ------------------------------------------------------------------

/**
 * Folders the owner has given the team work in — the only ones ever checked.
 * Spelled the way the tasks spell them, so the scheduler's folder hold and the
 * backlog's 맡기기 both line up with the queue. A folder that no longer exists
 * (a deleted project, a temp folder from a one-off run) is not a candidate
 * (M60) — its old tasks still name it, but there is nothing left to check.
 */
export function healthCandidates(): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of listRecentWorkspaces(MAX_CANDIDATES)) {
    if (!p || !isAbsolute(p)) continue;
    const key = resolve(p);
    if (seen.has(key)) continue;
    seen.add(key);
    if (isSelfRepository(key)) continue;
    if (!existsSync(key) || !existsSync(join(key, '.git'))) continue;
    out.push(p);
  }
  return out;
}

/** When a folder was last tried (checked, skipped or interrupted) — in memory; a restart forgets it. */
const lastAttempt = new Map<string, number>();
/** The last skip reason logged per folder, so a folder that stays dirty is one log line, not one an hour. */
const lastSkipLogged = new Map<string, string>();

export function resetHealthMemoryForTests(): void {
  lastAttempt.clear();
  lastSkipLogged.clear();
}

export interface DueOptions {
  now?: number;
  intervalMs?: number;
  /** Folders held by work right now (the scheduler's set). */
  busy?: ReadonlySet<string>;
}

/** Folders due for a check — never checked first, then the longest since. */
export function dueFolders(opts: DueOptions = {}): string[] {
  const now = opts.now ?? Date.now();
  const interval = opts.intervalMs ?? config.healthCheckIntervalMs;
  const checked = lastHealthCheckTimes();
  return healthCandidates()
    .filter((p) => !opts.busy?.has(p))
    .map((p) => {
      const at = checked.get(resolve(p));
      return { p, at: at ? Date.parse(at) || 0 : 0 };
    })
    .filter(({ p, at }) => now - at >= interval && now - (lastAttempt.get(resolve(p)) ?? 0) >= HEALTH_RETRY_MS)
    .sort((a, b) => a.at - b.at)
    .map(({ p }) => p);
}

// --- is it safe to check this folder now? ------------------------------------------------

/** Any task in this folder still waiting or running (isolated ones too — they belong to it). */
export function folderHasPendingWork(path: string): boolean {
  const key = resolve(path);
  return listTasks().some((t) => ACTIVE_TASK.has(t.status) && resolve(t.workspacePath) === key);
}

/** Read-only git, without taking the index lock the owner's own git might want. */
function gitRead(cwd: string, args: string[]): string {
  return runGit(cwd, args, {
    stderr: 'ignore',
    timeout: GIT_TIMEOUT_MS,
    env: { GIT_OPTIONAL_LOCKS: '0' },
    trim: false,
  });
}

export interface FolderChanges {
  /** Changed, added or deleted files git tracks. */
  tracked: number;
  /** Files git does not know yet (not counting ignored ones). */
  untracked: number;
}

export function folderChanges(path: string): FolderChanges {
  const lines = gitRead(path, ['status', '--porcelain']).split('\n').filter((l) => l.trim() !== '');
  const untracked = lines.filter((l) => l.startsWith('??')).length;
  return { tracked: lines.length - untracked, untracked };
}

export type Preflight = { ok: true; headSha: string } | { ok: false; reason: string };

/** Whether `path` may be checked right now, and the commit it would be checked at. */
export function preflightFolder(path: string): Preflight {
  try {
    if (!statSync(path).isDirectory()) return { ok: false, reason: '폴더가 아니에요' };
  } catch {
    return { ok: false, reason: '폴더가 없어요' };
  }
  if (folderHasPendingWork(path)) return { ok: false, reason: '이 폴더에 기다리거나 진행 중인 작업이 있어요' };
  let headSha: string;
  try {
    headSha = gitRead(path, ['rev-parse', 'HEAD']).trim();
  } catch {
    return { ok: false, reason: 'git 폴더가 아니거나 아직 커밋이 없어요' };
  }
  let changes: FolderChanges;
  try {
    changes = folderChanges(path);
  } catch {
    return { ok: false, reason: 'git 상태를 읽지 못했어요' };
  }
  if (changes.tracked + changes.untracked > 0) {
    return { ok: false, reason: '커밋 안 된 변경이 있어요 (주인이 작업 중일 수 있어요)' };
  }
  return { ok: true, headSha };
}

/**
 * The next folder to check, or null. Folders that are due but not ready are
 * remembered as tried, so they are looked at again in an hour rather than
 * on every scheduler tick.
 */
export function nextHealthTarget(opts: DueOptions = {}): string | null {
  const now = opts.now ?? Date.now();
  for (const path of dueFolders({ ...opts, now })) {
    const key = resolve(path);
    lastAttempt.set(key, now);
    const pre = preflightFolder(path);
    if (pre.ok) {
      lastSkipLogged.delete(key);
      return path;
    }
    if (lastSkipLogged.get(key) !== pre.reason) {
      lastSkipLogged.set(key, pre.reason);
      console.log(`[health] ${folderLabel(path)}: ${pre.reason} — 검진은 다음에 할게요`);
    }
  }
  return null;
}

// --- what to run -------------------------------------------------------------------------

export { detectTypecheckCommand };

export interface HealthCommand {
  kind: FolderHealthKind;
  command: string;
}

/** The tests (as the test gate finds them, the owner's saved command first), then the typecheck script. */
export function healthCommands(dir: string, fs: FolderReader = realFolderReader): HealthCommand[] {
  const out: HealthCommand[] = [];
  const test = detectTestCommand(dir, getWorkspaceSettings(dir).testCommand, fs);
  if (test) out.push({ kind: 'test', command: test.command });
  const typecheck = detectTypecheckCommand(dir, fs);
  if (typecheck) out.push({ kind: 'typecheck', command: typecheck });
  return out;
}

// --- did it really run? --------------------------------------------------------------------

/**
 * Output that says a tool or package was not there: the shell's own "not
 * found", an unresolved *package* name (never a path — a mistyped import of the
 * project's own file is a real failure), pnpm's install hint.
 */
const MISSING_OUTPUT: readonly RegExp[] = [
  /(?:^|[\s/])(?:ba)?sh: (?:(?:line )?\d+: )?[^\s:/]+: (?:command )?not found[ \t]*$/m,
  /Cannot find (?:module|package) ['"](?![./#]|file:)[^'"]+['"]/,
  /node_modules missing, did you mean to install\?/,
];

/**
 * A failed run that only failed because packages are not installed. Takes both:
 * the output says something is missing AND the folder really has no install —
 * either alone can be a real failure. An assertion that failed did run.
 */
function failedForMissingInstall(dir: string, output: string, fs: FolderReader = realFolderReader): boolean {
  if (/\bAssertionError\b|\bERR_ASSERTION\b/.test(output)) return false;
  if (!MISSING_OUTPUT.some((re) => re.test(output))) return false;
  if (dependenciesNotInstalled(dir, fs)) return true;
  // A workspace root may list no packages of its own.
  const isWorkspaceRoot =
    fs.exists(join(dir, 'pnpm-workspace.yaml')) || /"workspaces"\s*:/.test(fs.readText(join(dir, 'package.json')) ?? '');
  if (isWorkspaceRoot && !fs.exists(join(dir, 'node_modules')) && !fs.exists(join(dir, '.pnp.cjs'))) return true;
  // One workspace package left uninstalled: `pnpm -r` starts its lines with that package's folder.
  return [...output.matchAll(/^(\S+) \S+?(?:\$|:) /gm)].some(([, sub]) => dependenciesNotInstalled(join(dir, sub), fs));
}

// --- the suggestion ------------------------------------------------------------------------

export function healthSuggestionTitle(path: string, kind: FolderHealthKind): string {
  return `${folderLabel(path)} ${FOLDER_HEALTH_KIND_KO[kind]}가 깨졌어요`;
}

/** The suggestion's body — written so that 맡기기 turns it straight into the fixing task's prompt. */
export function healthSuggestionDetail(check: FolderHealthCheck, headSha: string): string {
  const what = FOLDER_HEALTH_KIND_KO[check.kind];
  const result =
    check.status === 'timeout'
      ? `시간 안에 끝나지 않았어요 (${formatTestDuration(check.durationMs)})`
      : `종료 코드 ${check.exitCode ?? '없음'}, ${formatTestDuration(check.durationMs)}`;
  const noCheating =
    check.kind === 'typecheck'
      ? '- any, 무시 주석(@ts-ignore 등), 검사 설정 완화로 오류를 덮지 마세요.'
      : '- 테스트를 지우거나, 건너뛰게(skip) 하거나, 단정을 약하게 만들어서 통과시키지 마세요.';
  const lines = [
    `할 일이 없을 때 서버가 이 폴더를 건강검진했더니 ${what}가 통과하지 않았어요.`,
    '',
    `- 명령: \`${check.command}\``,
    `- 결과: ${result}`,
    `- 검사한 커밋: ${headSha.slice(0, 7) || '알 수 없음'}`,
    '',
    '## 할 일',
    `- 먼저 \`${check.command}\`를 돌려 지금도 실패하는지 확인하세요. 이미 통과하면 아무것도 바꾸지 말고 그렇다고 보고하세요.`,
    check.kind === 'typecheck'
      ? '- 타입 오류의 원인을 찾아 코드를 고치세요.'
      : '- 실패 원인을 찾아 고치세요. 테스트가 틀렸다는 확신이 있을 때만 테스트를 고치고, 그 이유를 보고에 적으세요.',
    noCheating,
    '- 고친 뒤 같은 명령을 다시 돌려 통과하는지 확인하세요.',
  ];
  const tail = outputTail(check.outputTail, DETAIL_OUTPUT_CHARS);
  if (tail) lines.push('', '----- 출력 끝부분 -----', tail, '----- 끝 -----');
  return lines.join('\n');
}

function sameFolder(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

/**
 * Files what broke and closes what was fixed:
 * - passed → every open suggestion of that kind for the folder is closed;
 * - failed / timed out → filed once; while one is open nothing is added, and
 *   a failure the owner already turned down (안 할래요) is not filed again
 *   until the folder has passed once;
 * - could not run / nothing to run → says nothing either way.
 */
function settleSuggestions(
  path: string,
  checks: readonly FolderHealthCheck[],
  previous: FiledSuggestions,
  headSha: string,
): { filed: FiledSuggestions; added: number; closed: number } {
  const filed: FiledSuggestions = { ...previous };
  let added = 0;
  let closed = 0;
  for (const kind of FOLDER_HEALTH_KINDS) {
    const check = checks.find((c) => c.kind === kind);
    if (!check) continue;
    const title = healthSuggestionTitle(path, kind);
    const open = listBacklog().filter(
      (b) => b.source === FOLDER_HEALTH_SOURCE && b.title === title && sameFolder(b.workspacePath, path),
    );
    if (check.status === 'passed') {
      for (const b of open) {
        // 'dismissed' is the backlog's only closed-without-a-task state.
        updateBacklogStatus(b.id, 'dismissed');
        closed += 1;
      }
      delete filed[kind];
      continue;
    }
    if (check.status !== 'failed' && check.status !== 'timeout') continue;
    if (open.length > 0) {
      filed[kind] = open[0].id;
      continue;
    }
    const before = filed[kind] ? getBacklogItem(filed[kind]!) : undefined;
    if (before?.status === 'dismissed') continue;
    const saved = insertBacklogItem({
      title,
      detail: healthSuggestionDetail(check, headSha),
      source: FOLDER_HEALTH_SOURCE,
      workspacePath: path,
    });
    if (saved) {
      filed[kind] = saved.id;
      added += 1;
    }
  }
  return { filed, added, closed };
}

// --- one check --------------------------------------------------------------------------------

export interface HealthCheckOptions {
  /** Aborting stops the running command (the scheduler uses it when it shuts down). */
  signal?: AbortSignal;
  deps?: ProcDeps;
  reader?: FolderReader;
  /** Per command; the test gate's limit when omitted (AITEAM_TEST_GATE_TIMEOUT_MIN). */
  timeoutMs?: number;
  /** How often to look for work queued in the folder meanwhile. */
  watchMs?: number;
  now?: () => Date;
}

export type HealthOutcome =
  | { kind: 'checked'; record: FolderHealthRecord; added: number; closed: number }
  | { kind: 'skipped'; reason: string }
  | { kind: 'cancelled'; reason: string };

/**
 * Checks one folder. Never throws for an ordinary reason (not ready, nothing
 * to run, a command that fails); a cancelled check leaves no record and
 * touches no suggestion.
 */
export async function checkFolderHealth(path: string, opts: HealthCheckOptions = {}): Promise<HealthOutcome> {
  const pre = preflightFolder(path);
  if (!pre.ok) return { kind: 'skipped', reason: pre.reason };

  const abort = new AbortController();
  let reason = '';
  const stop = (why: string) => {
    if (abort.signal.aborted) return;
    reason = why;
    abort.abort();
  };
  const onOuterAbort = () => stop('검진을 멈췄어요');
  if (opts.signal?.aborted) onOuterAbort();
  else opts.signal?.addEventListener('abort', onOuterAbort, { once: true });
  // Work queued for this folder wins at once — the owner asked for that. A
  // folder deleted meanwhile has nothing left to check (M60).
  const watcher = setInterval(() => {
    if (folderHasPendingWork(path)) stop('이 폴더에 새 작업이 들어와서 검진을 멈췄어요');
    else if (!existsSync(path)) stop(FOLDER_GONE);
  }, opts.watchMs ?? WATCH_MS);
  watcher.unref?.();

  const checks: FolderHealthCheck[] = [];
  let notInstalled = false;
  try {
    for (const cmd of healthCommands(path, opts.reader)) {
      if (abort.signal.aborted) break;
      console.log(`[health] ${folderLabel(path)}: ${cmd.command}`);
      const r = await runTestCommand(cmd.command, path, {
        deps: opts.deps,
        timeoutMs: opts.timeoutMs,
        signal: abort.signal,
      });
      if (r.status === 'cancelled') break;
      // Not installed is "could not check", like the shell's 127 — never "broken".
      const missing = r.status === 'failed' && failedForMissingInstall(path, r.outputTail, opts.reader);
      if (missing) notInstalled = true;
      checks.push({
        kind: cmd.kind,
        command: cmd.command,
        status: missing ? 'error' : r.status,
        exitCode: r.exitCode,
        durationMs: r.durationMs,
        outputTail: r.outputTail,
      });
    }
  } finally {
    clearInterval(watcher);
    opts.signal?.removeEventListener('abort', onOuterAbort);
  }

  // What the run left behind — written down, never reverted.
  let after: FolderChanges | null = null;
  try {
    after = folderChanges(path);
  } catch {
    after = null;
  }

  if (abort.signal.aborted) {
    if (after && after.tracked > 0) {
      console.warn(`[health] ${folderLabel(path)}: 멈춘 검진이 파일 ${after.tracked}개를 바꿔 두었어요 (되돌리지 않았어요)`);
    }
    return { kind: 'cancelled', reason: reason || '검진을 멈췄어요' };
  }

  // Gone before the watcher saw it: no record and no suggestion for a folder
  // that is not there — 맡기기 on one would only fail (M60).
  if (!existsSync(path)) return { kind: 'skipped', reason: FOLDER_GONE };

  const notes: string[] = [];
  if (notInstalled) notes.push(NOT_INSTALLED);
  if (after && after.tracked > 0) notes.push('검사하면서 파일이 바뀌었어요');
  if (after && after.untracked > 0) notes.push('검사하면서 새 파일이 생겼어요');

  const previous = getFolderHealth(path)?.filed ?? {};
  const { filed, added, closed } = settleSuggestions(path, checks, previous, pre.headSha);
  const record = saveFolderHealth(
    path,
    {
      // A check that never ran for lack of an install must not read as "passed".
      status: notInstalled && folderHealthStatusOf(checks) === 'passed' ? 'error' : folderHealthStatusOf(checks),
      checkedAt: (opts.now?.() ?? new Date()).toISOString(),
      headSha: pre.headSha,
      note: notes.join(' · '),
      checks,
    },
    filed,
  );
  return { kind: 'checked', record, added, closed };
}

/** One log line for a finished check — read the morning after, with no other context. */
export function describeOutcome(path: string, outcome: HealthOutcome): string {
  const name = folderLabel(path);
  if (outcome.kind !== 'checked') return `${name}: ${outcome.reason}`;
  const { record, added, closed } = outcome;
  if (record.checks.length === 0) return `${name}: 돌릴 테스트가 없어요`;
  const parts = record.checks.map(
    (c) =>
      `${FOLDER_HEALTH_KIND_KO[c.kind]} ${
        c.status === 'passed' ? '통과' : c.status === 'failed' || c.status === 'timeout' ? '깨짐' : '못 돌림'
      } (${formatTestDuration(c.durationMs)})`,
  );
  const extra = [
    added > 0 ? `제안 ${added}개 올림` : '',
    closed > 0 ? `고쳐진 제안 ${closed}개 닫음` : '',
    record.note,
  ].filter(Boolean);
  return `${name}: ${parts.join(' · ')}${extra.length > 0 ? ` — ${extra.join(' · ')}` : ''}`;
}
