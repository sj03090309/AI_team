import type { ArtifactType } from '@aiteam/shared';
import {
  getRunBaseSha,
  insertStageResumeNote,
  listRunCommits,
  setRunBaseSha,
  type InterruptReason,
  type StageResumeNote,
} from '../db/run-stages.js';
import type { RunChanges } from './context.js';
import { stageCheckpoint } from './stage-log.js';
import { git, gitHeadSha, gitIsAncestorOfHead } from './workspace-git.js';

/**
 * M59 인수인계 (hand-offs between stages): the git facts behind them.
 *
 * - The run's whole range (base..HEAD) for the stages that review the work, so
 *   they stop reading `HEAD~1` — one stage's commit — as "the change".
 * - What a stage cut short (rate limit, dropped connection, error…) left behind,
 *   so the attempt that resumes it continues from the [wip] commit instead of
 *   starting over.
 */

/** Patches with more changed lines than this are only described, not pasted. */
export const RUN_PATCH_MAX_LINES = 300;
/** …and never more than this many characters of patch, whatever the line count (minified files). */
export const RUN_PATCH_MAX_CHARS = 40_000;

/**
 * The commit this run started from. Written down at the start of a fresh run;
 * for a run started before that existed, the parent of its first recorded
 * commit is the next best thing, and failing that the current HEAD (stored,
 * so the answer does not move on later resumes).
 */
export function resolveRunBase(runId: string, cwd: string, currentHead: string): string {
  const stored = getRunBaseSha(runId);
  if (stored) return stored;
  let base = currentHead;
  const first = listRunCommits(runId)[0];
  if (first) {
    try {
      base = git(cwd, ['rev-parse', `${first.sha}^`]);
    } catch {
      // A root commit or a vanished one — the current HEAD will have to do.
    }
  }
  setRunBaseSha(runId, base);
  return base;
}

/** Everything this run changed so far: base..head, with the patch when it is small. */
export function collectRunChanges(cwd: string, base: string, head: string): RunChanges {
  if (base === head) return { base, head, commits: 0, files: [], added: 0, removed: 0, patch: null };
  const range = `${base}..${head}`;
  const commits = Number(git(cwd, ['rev-list', '--count', range])) || 0;
  let added = 0;
  let removed = 0;
  const files: string[] = [];
  for (const line of git(cwd, ['diff', '--numstat', range]).split('\n')) {
    if (!line) continue;
    const [a, d, ...name] = line.split('\t');
    // Binary files report "-" for both counts.
    added += Number(a) || 0;
    removed += Number(d) || 0;
    files.push(name.join('\t'));
  }
  let patch: string | null = null;
  if (added + removed <= RUN_PATCH_MAX_LINES) {
    const full = git(cwd, ['diff', range]);
    if (full.length <= RUN_PATCH_MAX_CHARS) patch = full;
  }
  return { base, head, commits, files, added, removed, patch };
}

/** How much of an interrupted stage's last words are kept for the next attempt. */
const RESUME_REPORT_MAX_CHARS = 1500;

/**
 * stageCheckpoint() for a stage that stopped part-way, plus a note for the
 * attempt that resumes it: the [wip] commit, the files in it, and the tail of
 * what the agent last said. Best-effort like the rest of the bookkeeping — a
 * failure to write the note must never turn a pause into a crash.
 */
export function checkpointInterruptedStage(p: {
  runId: string;
  cwd: string;
  stage: string;
  produces: ArtifactType;
  /** HEAD when this attempt started (or the first interrupted attempt, on a resume). */
  attemptBase: string;
  message: string;
  reason: InterruptReason;
  report: string;
  /** The Claude session the stage ran in (M60) — see resumableSessionId. */
  sessionId?: string | null;
}): void {
  const { committed } = stageCheckpoint(p.runId, p.cwd, p.stage, p.message);
  try {
    const wipSha = committed ? gitHeadSha(p.cwd) : null;
    const files =
      wipSha && wipSha !== p.attemptBase
        ? git(p.cwd, ['diff', '--name-only', `${p.attemptBase}..${wipSha}`]).split('\n').filter(Boolean)
        : [];
    const text = p.report.trim();
    const reportTail = text.length > RESUME_REPORT_MAX_CHARS ? `…${text.slice(-RESUME_REPORT_MAX_CHARS).trimStart()}` : text;
    const sessionId = p.sessionId ?? null;
    // Nothing done, nothing said, no conversation to go back to: nothing to hand over.
    if (!wipSha && !reportTail && !sessionId) return;
    insertStageResumeNote(p.runId, {
      stage: p.stage,
      produces: p.produces,
      baseSha: p.attemptBase,
      wipSha,
      files,
      reportTail,
      reason: p.reason,
      sessionId,
    });
  } catch (err) {
    console.warn(
      `[pipeline] 멈춘 단계의 이어 하기 메모를 남기지 못했어요 (run ${p.runId}, ${p.stage}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Where a resumed stage's diff should start: where its FIRST interrupted attempt
 * started, so the finished artifact covers the [wip] commit too and not just
 * what the last attempt added. Falls back to the current HEAD when that commit
 * is no longer in this branch's history (rolled back, rewritten).
 */
export function resumeBaseSha(cwd: string, notes: readonly StageResumeNote[], currentHead: string): string {
  const first = notes[0]?.baseSha;
  if (!first || first === currentHead) return currentHead;
  try {
    return gitIsAncestorOfHead(cwd, first) ? first : currentHead;
  } catch {
    return currentHead;
  }
}

/**
 * Stops after which the stage's own session is worth continuing (M60): the
 * session was doing its job and the outside world cut it off. A stage stopped
 * for a timeout, an error or runaway spend went wrong inside the session, and
 * a cancel is the owner changing their mind — those start fresh, with the
 * note.
 */
const RESUMABLE_REASONS: ReadonlySet<InterruptReason> = new Set<InterruptReason>(['rate-limit', 'connection']);

/**
 * The Claude session the next attempt of this stage should continue instead
 * of starting over (M60), or null. Only the latest interruption counts: if
 * that one was not resumable, its session is not one to go back to.
 */
export function resumableSessionId(notes: readonly StageResumeNote[]): string | null {
  const last = notes.at(-1);
  if (!last?.sessionId || !RESUMABLE_REASONS.has(last.reason)) return null;
  return last.sessionId;
}
