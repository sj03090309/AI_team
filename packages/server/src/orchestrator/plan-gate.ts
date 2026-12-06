import { clearPlanNoteByRunId, getPlanNoteByRunId } from '../db/tasks.js';
import { truncate } from './context.js';

/**
 * M55-④ plan approval — the small pieces the pipeline and the approve/revise
 * routes share. The pipeline decides WHEN to stop (see runPipeline); the
 * routes decide what happens next; this file is only the owner's note.
 */

/** Shown as the run's stop reason while it waits. */
export const PLAN_PAUSE_REASON = '계획 확인 대기';

/** Longest note or feedback the routes accept. */
export const PLAN_NOTE_MAX_CHARS = 2000;

/** The note to hand to the next stage that actually runs, if the owner left one. */
export function peekPlanNote(runId: string): string | null {
  return getPlanNoteByRunId(runId);
}

/** Marks the note as delivered. Called once the stage that received it has finished. */
export function consumePlanNote(runId: string): void {
  clearPlanNoteByRunId(runId);
}

/** Puts the owner's note at the end of a stage prompt, where it is read last. */
export function appendOwnerNote(promptText: string, note: string | null): string {
  return note ? `${promptText}\n\n${note}` : promptText;
}

/** The note stored when the owner approves the plan with a comment. */
export function approvalNote(note: string): string {
  return `## 오너 메모 (계획을 확인하고 남긴 말)\n${note.trim()}`;
}

/**
 * The note stored when the owner asks for a different plan: the plan they
 * read (the planner has no memory of it — each stage starts from artifacts)
 * and what they want changed.
 */
export function revisionNote(previousPlan: string, feedback: string): string {
  return [
    '## 오너 피드백 — 계획을 다시 써 주세요',
    '앞서 쓴 계획을 오너가 읽고 고쳐 달라고 했어요. 아래 피드백을 반영해 계획 전체를 다시 쓰세요.',
    '',
    '### 이전 계획',
    previousPlan.trim() ? truncate(previousPlan, 6000) : '(남아 있지 않아요)',
    '',
    '### 오너 피드백',
    feedback.trim(),
  ].join('\n');
}
