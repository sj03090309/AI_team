import { z } from 'zod';
import { artifactTypeSchema } from './artifacts.js';
import { runStatusSchema, stageStatusSchema } from './run.js';
import { taskStatusSchema } from './task.js';
import { activityEventSchema, steerConsumedEventSchema } from './features.js';
import { USAGE_WINDOW_TYPES } from './usage-yield.js';
import { questionAskedEventSchema, questionResolvedEventSchema } from './questions.js';

/** Emitted once when a run begins. */
export const runStartedEventSchema = z.object({
  type: z.literal('run-started'),
  runId: z.string(),
  preset: z.string(),
  task: z.string(),
  tokenBudget: z.number(),
  costBudgetUsd: z.number(),
  createdAt: z.string(),
  /**
   * The stages this run will go through, in order (M47). 'auto' runs compose
   * their pipeline per task, so the dashboard can't look the list up by
   * preset name — without this the progress bar only ever counted the stages
   * it had already seen, and read "3/3" on a run with four still to go.
   */
  stages: z.array(z.string()).optional(),
});
export type RunStartedEvent = z.infer<typeof runStartedEventSchema>;

/** Emitted when a pipeline stage (agent turn) starts. */
export const stageStartedEventSchema = z.object({
  type: z.literal('stage-started'),
  runId: z.string(),
  stage: z.string(),
  agent: z.string(),
  status: stageStatusSchema,
  startedAt: z.string(),
});
export type StageStartedEvent = z.infer<typeof stageStartedEventSchema>;

/** Emitted when a pipeline stage finishes (success, failure, or skip). */
export const stageCompletedEventSchema = z.object({
  type: z.literal('stage-completed'),
  runId: z.string(),
  stage: z.string(),
  agent: z.string(),
  status: stageStatusSchema,
  completedAt: z.string(),
});
export type StageCompletedEvent = z.infer<typeof stageCompletedEventSchema>;

/** Emitted whenever a new artifact is persisted. */
export const artifactCreatedEventSchema = z.object({
  type: z.literal('artifact-created'),
  runId: z.string(),
  artifactId: z.string(),
  artifactType: artifactTypeSchema,
  producedBy: z.string(),
  createdAt: z.string(),
});
export type ArtifactCreatedEvent = z.infer<typeof artifactCreatedEventSchema>;

/** Emitted whenever token/cost usage changes for a run. */
export const budgetUpdatedEventSchema = z.object({
  type: z.literal('budget-updated'),
  runId: z.string(),
  tokensUsed: z.number(),
  tokenBudget: z.number(),
  costUsedUsd: z.number(),
  costBudgetUsd: z.number(),
});
export type BudgetUpdatedEvent = z.infer<typeof budgetUpdatedEventSchema>;

/** Emitted once when a run finishes successfully or with a failure. */
export const runCompletedEventSchema = z.object({
  type: z.literal('run-completed'),
  runId: z.string(),
  status: runStatusSchema,
  completedAt: z.string(),
});
export type RunCompletedEvent = z.infer<typeof runCompletedEventSchema>;

/** Emitted when a run is halted mid-flight (e.g. rate limited, budget exceeded, manual stop). */
export const runHaltedEventSchema = z.object({
  type: z.literal('run-halted'),
  runId: z.string(),
  reason: z.string(),
  haltedAt: z.string(),
  /**
   * Unix seconds when the halt is expected to clear (e.g. Claude Pro rate
   * limit reset), if known. Added in M6 for rate-limit pauses — the actual
   * sleep/resume scheduler is M8; for now this is purely informational.
   */
  resetsAt: z.number().optional(),
});
export type RunHaltedEvent = z.infer<typeof runHaltedEventSchema>;

/** Emitted once when a task is added to the queue. */
export const taskQueuedEventSchema = z.object({
  type: z.literal('task-queued'),
  taskId: z.string(),
  title: z.string(),
  status: taskStatusSchema,
  createdAt: z.string(),
});
export type TaskQueuedEvent = z.infer<typeof taskQueuedEventSchema>;

/** Emitted whenever a task's status/priority/position changes (CRUD edits, not just scheduler-driven transitions). */
export const taskUpdatedEventSchema = z.object({
  type: z.literal('task-updated'),
  taskId: z.string(),
  status: taskStatusSchema,
  updatedAt: z.string(),
});
export type TaskUpdatedEvent = z.infer<typeof taskUpdatedEventSchema>;

/** Emitted when the scheduler picks a task off the queue and kicks off its run. */
export const taskStartedEventSchema = z.object({
  type: z.literal('task-started'),
  taskId: z.string(),
  runId: z.string(),
  startedAt: z.string(),
});
export type TaskStartedEvent = z.infer<typeof taskStartedEventSchema>;

/** Emitted when a task's run finishes, in any terminal-for-now state (completed/failed/paused). */
export const taskCompletedEventSchema = z.object({
  type: z.literal('task-completed'),
  taskId: z.string(),
  runId: z.string().nullable(),
  status: taskStatusSchema,
  completedAt: z.string(),
});
export type TaskCompletedEvent = z.infer<typeof taskCompletedEventSchema>;

// --- M8: quota-aware scheduler (sleep/wake/resume) events ---

/** Emitted whenever the rate-limit window's token usage changes — the M8 analog of budget-updated, quota-scoped rather than per-run. */
export const quotaUpdatedEventSchema = z.object({
  type: z.literal('quota-updated'),
  windowTokensUsed: z.number(),
  windowResetAt: z.string().nullable(),
  sleeping: z.boolean(),
  /** M59: how much of the plan window Claude last said is used — see UsageReading. Absent from older senders. */
  usage: z
    .object({
      utilizationPct: z.number(),
      windowType: z.enum(USAGE_WINDOW_TYPES).nullable(),
      resetsAt: z.string(),
      seenAt: z.string(),
    })
    .nullable()
    .optional(),
  /** M59: why new stages are held back right now, if they are — see UsageGateState. */
  usageGate: z
    .object({ kind: z.enum(['yield', 'window-end']), until: z.string() })
    .nullable()
    .optional(),
});
export type QuotaUpdatedEvent = z.infer<typeof quotaUpdatedEventSchema>;

/** Emitted the moment a stage reports a rate limit (status !== 'allowed'), before the scheduler computes sleepUntil. */
export const quotaExhaustedEventSchema = z.object({
  type: z.literal('quota-exhausted'),
  taskId: z.string().nullable(),
  runId: z.string().nullable(),
  reason: z.string(),
  exhaustedAt: z.string(),
});
export type QuotaExhaustedEvent = z.infer<typeof quotaExhaustedEventSchema>;

/** Emitted right after quota-exhausted, once the scheduler has computed when it'll wake (real resetsAt, or a backoff fallback). */
export const sleepingEventSchema = z.object({
  type: z.literal('sleeping'),
  taskId: z.string().nullable(),
  runId: z.string().nullable(),
  sleepUntil: z.string(),
  /** True if `sleepUntil` came from the exponential-backoff fallback rather than a real rate_limit_event resetsAt. */
  usedFallback: z.boolean(),
});
export type SleepingEvent = z.infer<typeof sleepingEventSchema>;

/** Emitted when the scheduler's sleep timer fires (or boot recovery finds an already-passed sleepUntil) and it's about to resume. */
export const wakingEventSchema = z.object({
  type: z.literal('waking'),
  taskId: z.string().nullable(),
  runId: z.string().nullable(),
  wokeAt: z.string(),
});
export type WakingEvent = z.infer<typeof wakingEventSchema>;

/** Emitted when the scheduler actually hands a previously-paused task/run back to runPipeline(). */
export const resumedEventSchema = z.object({
  type: z.literal('resumed'),
  taskId: z.string(),
  runId: z.string(),
  resumedAt: z.string(),
});
export type ResumedEvent = z.infer<typeof resumedEventSchema>;

/**
 * Emitted when a stage reports an authentication error (distinct from a rate
 * limit — never auto-retried/slept, the scheduler halts entirely so it
 * doesn't quietly fail every remaining queued task overnight).
 */
export const authErrorEventSchema = z.object({
  type: z.literal('auth-error'),
  taskId: z.string().nullable(),
  runId: z.string().nullable(),
  message: z.string(),
  occurredAt: z.string(),
});
export type AuthErrorEvent = z.infer<typeof authErrorEventSchema>;

// --- M12: cancel / stuck-task visibility ---

/**
 * Emitted the instant a cancel request is accepted, before the in-flight
 * stage actually stops — interrupting a live agent session isn't
 * instantaneous, and without this the cancel button just sat there with no
 * feedback for however long the current turn took to unwind. The task's real
 * terminal status ('cancelled') arrives afterwards via the normal
 * task-updated/task-completed event once the pipeline finishes handling it.
 */
export const taskCancelRequestedEventSchema = z.object({
  type: z.literal('task-cancel-requested'),
  taskId: z.string(),
  requestedAt: z.string(),
});
export type TaskCancelRequestedEvent = z.infer<typeof taskCancelRequestedEventSchema>;

/** Discriminated union of every WebSocket message the server may push to clients. */
// --- M16: idle-time craft study ---

/**
 * Emitted when a teammate finishes studying their field during idle time
 * (see server study/index.ts). Carries only a count — the notes themselves are
 * fetched from /api/trends, same "event → REST refetch" pattern used elsewhere.
 */
export const studiedEventSchema = z.object({
  type: z.literal('studied'),
  role: z.string(),
  noteCount: z.number(),
  at: z.string(),
});
export type StudiedEvent = z.infer<typeof studiedEventSchema>;

/**
 * Emitted when the suggestions list changes on its own during idle time — the
 * folder health check (M59) files what is broken and closes it again once a
 * later check passes.
 *
 * Count only, like `studied` — the suggestions themselves come from
 * /api/backlog. Without this the panel only refreshed when the task list
 * changed, and idle-time work happens precisely when nothing in the task list
 * is moving, so new suggestions would sit unseen until the owner reloaded.
 */
export const backlogUpdatedEventSchema = z.object({
  type: z.literal('backlog-updated'),
  addedCount: z.number(),
  /**
   * Who changed the list: 'health' = the idle-time folder health check (M59),
   * which also closes suggestions again (addedCount 0) when a broken folder passes.
   */
  source: z.string().optional(),
  at: z.string(),
});
export type BacklogUpdatedEvent = z.infer<typeof backlogUpdatedEventSchema>;

export const wsEventSchema = z.discriminatedUnion('type', [
  runStartedEventSchema,
  stageStartedEventSchema,
  stageCompletedEventSchema,
  artifactCreatedEventSchema,
  budgetUpdatedEventSchema,
  runCompletedEventSchema,
  runHaltedEventSchema,
  taskQueuedEventSchema,
  taskUpdatedEventSchema,
  taskStartedEventSchema,
  taskCompletedEventSchema,
  quotaUpdatedEventSchema,
  quotaExhaustedEventSchema,
  sleepingEventSchema,
  wakingEventSchema,
  resumedEventSchema,
  authErrorEventSchema,
  taskCancelRequestedEventSchema,
  studiedEventSchema,
  backlogUpdatedEventSchema,
  activityEventSchema,
  steerConsumedEventSchema,
  questionAskedEventSchema,
  questionResolvedEventSchema,
]);
export type WsEvent = z.infer<typeof wsEventSchema>;
