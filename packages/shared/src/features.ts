import { z } from 'zod';
import { stageStatusSchema } from './run.js';

/**
 * M55 contracts — shared by the server and the dashboard so both sides can be
 * built at the same time. Each shape here is what one endpoint returns or one
 * WebSocket event carries; the endpoint is named next to it.
 */

// --- ③ live activity: what an agent is touching right now -----------------

/** The kind of thing an agent did, from its tool calls. */
export const ACTIVITY_KINDS = ['read', 'edit', 'write', 'run', 'search', 'other'] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export const activityEntrySchema = z.object({
  id: z.number(),
  runId: z.string(),
  stage: z.string(),
  /** The agent role that acted (pm, backend, qa, ...). */
  role: z.string(),
  kind: z.enum(ACTIVITY_KINDS),
  /**
   * What it acted on: a workspace-relative file path, a shell command, a
   * search pattern. Already truncated (≤160 chars) and scrubbed of anything
   * that looks like a secret by the server.
   */
  target: z.string(),
  at: z.string(),
});
/** GET /api/runs/:id/activity → { entries: ActivityEntry[] } (oldest first). */
export type ActivityEntry = z.infer<typeof activityEntrySchema>;

/** WS: one new activity entry, as it happens. */
export const activityEventSchema = z.object({
  type: z.literal('activity'),
  entry: activityEntrySchema,
});
export type ActivityEvent = z.infer<typeof activityEventSchema>;

// --- ③ steering: a note from the owner while a run is going ---------------

/**
 * POST /api/runs/:id/steer { text } → SteerNote. GET same path → { notes }.
 * While a Claude stage is running, a note goes straight into that stage's live
 * session (M59: `consumedLive`). Otherwise — between stages, while resting, on
 * Codex — it is handed to the next stage that starts, so `consumedStage` stays
 * null until then.
 */
export interface SteerNote {
  id: number;
  runId: string;
  text: string;
  createdAt: string;
  consumedAt: string | null;
  consumedStage: string | null;
  /** True when the note reached a stage that was already running, not the next one. Absent before M59. */
  consumedLive?: boolean;
}

/** WS: a steer note was handed to a stage. */
export const steerConsumedEventSchema = z.object({
  type: z.literal('steer-consumed'),
  runId: z.string(),
  noteId: z.number(),
  stage: z.string(),
  /** M59: delivered into the stage while it was running (not at the start of the next one). */
  live: z.boolean().optional(),
});
export type SteerConsumedEvent = z.infer<typeof steerConsumedEventSchema>;

// --- ⑤ forecast: when will the queue be done -------------------------------

/** GET /api/forecast */
export interface Forecast {
  /** Tasks still to run (pending + paused + running). */
  remainingTasks: number;
  /** Median wall-clock minutes of recent completed runs, null with no history. */
  typicalRunMinutes: number | null;
  /** How many completed runs that median came from. */
  sampleSize: number;
  /** Best guess at when the last remaining task finishes; null when unknown or nothing left. */
  etaAt: string | null;
  /** One Korean sentence saying how the guess was made, shown as-is. */
  basis: string;
}

// --- ④ plan approval / ⑦ rollback: a run's stages --------------------------

/** Why a paused task is waiting on the owner rather than on a rate limit. */
export const TASK_HOLD_REASONS = ['plan-approval'] as const;
export type TaskHoldReason = (typeof TASK_HOLD_REASONS)[number];

/** GET /api/runs/:id/stages → { stages: StageRecord[] } in pipeline order. */
export interface StageRecord {
  stage: string;
  /** Agent role name (pm, designer, backend, ...). */
  role: string;
  status: z.infer<typeof stageStatusSchema>;
  startedAt: string | null;
  endedAt: string | null;
  /** The commit this stage left in the workspace, if it changed files. */
  commitSha: string | null;
  /** True when POST /rollback can take the workspace back to just after this stage. */
  canRollbackTo: boolean;
}

/** POST /api/runs/:id/rollback { toStage } → RollbackResult. */
export interface RollbackResult {
  /** Commits that were reverted (newest first). Reverts are new commits — history is never rewritten. */
  reverted: string[];
  head: string;
}
