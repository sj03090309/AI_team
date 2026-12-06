import { z } from 'zod';
import type { TaskHoldReason } from './features.js';
import type { TaskAttachment } from './attachments.js';
import type { TaskIsolationReason } from './landing.js';
import type { PrecheckWarning } from './precheck.js';

/** Lifecycle status of a queued unattended-run task. 'cancelled' = the owner stopped it deliberately (M12). */
export const taskStatusSchema = z.enum([
  'pending',
  'running',
  'paused',
  'completed',
  /**
   * Every stage ran, but the tech lead's verdict was 반려/조건부 승인 and the
   * one automatic fix pass didn't clear it (M17). Distinct from 'completed'
   * because the queue saying "다 됐어요" for work the reviewer rejected is the
   * one lie that matters overnight: eight tasks finish, three were rejected,
   * and nothing on screen says which.
   */
  'needs-review',
  'failed',
  'cancelled',
]);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

/**
 * A queued unit of work for the scheduler (see server/src/scheduler/index.ts).
 * Each task pins its own workspace — unlike M6, where every run shared the
 * single config.workspacePath, M7 lets a queue mix work across different
 * project directories.
 */
export interface Task {
  id: string;
  title: string;
  prompt: string;
  preset: string;
  workspacePath: string;
  /** Higher runs first. */
  priority: number;
  /** Insertion order tiebreaker within the same priority. */
  position: number;
  status: TaskStatus;
  /** The most recent run this task kicked off, if any. */
  runId: string | null;
  /**
   * Set when this task continues an earlier one ("이어서 작업"): the finished
   * task whose result it builds on. Lets the UI show a chain, and marks the
   * prompt as a follow-up rather than a from-scratch build.
   */
  parentTaskId: string | null;
  /** Which coding agent does the work (M51). Each has its own usage limit. */
  engine: TaskEngine;
  /**
   * ④ (M55) Stop after the planner's spec and wait for the owner to approve
   * it before any code is written. Optional so older rows/clients still fit.
   */
  planFirst?: boolean;
  /**
   * ① (M55) Run in its own git worktree, so it can go at the same time as
   * other work in the same repository. Off = the old one-folder-one-queue way.
   */
  isolated?: boolean;
  /**
   * M59-E: the local branch an isolated task's commits go onto — its own, or
   * the one of the unmerged task it continues. Null = it works (or worked) in
   * the folder itself. Its result reaches the folder only by 내 폴더에 반영
   * (or a PR merge), see landing.ts.
   */
  workBranch?: string | null;
  /** M59-E: why it went to its own workspace without being asked (see TaskIsolationReason). */
  isolatedReason?: TaskIsolationReason | null;
  /**
   * 혼자 빠르게 (M59): one engineer and nothing else — no planner, tests,
   * review or security pass (the planner stays only with planFirst on).
   * Only changes an 'auto' task; a preset picked by name is left as it is.
   */
  solo?: boolean;
  /**
   * What the owner wrote for THIS task when `prompt` carries more (M59): a
   * follow-up's prompt starts with the earlier request, its files and the
   * last review, which the agents need but which must not decide how big the
   * new job is. Null/absent = `prompt` is the request itself.
   */
  request?: string | null;
  /** What the submit-time check found the team cannot do (M59) — recorded, never blocking. */
  precheck?: PrecheckWarning[];
  /** Set while a paused task waits on the owner (e.g. plan approval), not on a rate limit. */
  holdReason?: TaskHoldReason | null;
  /**
   * Pictures the owner attached (M59 사진 첨부). Filled in by the routes that
   * hand tasks to the screen (the list, create, follow-up); absent = none.
   */
  attachments?: TaskAttachment[];
  createdAt: string;
  updatedAt: string;
}

/**
 * The coding agent a task runs on (M51): Claude Code (Pro/Max login) or Codex
 * (ChatGPT login). Both are subscription logins — never API-key billing.
 */
export const TASK_ENGINES = ['claude', 'codex'] as const;
export type TaskEngine = (typeof TASK_ENGINES)[number];

/**
 * New work runs on Claude Code (M59): the owner works on Claude only, and the
 * quota rows, budgets and the usage card read this engine when none is named —
 * with 'codex' here the "Claude" slot showed Codex's numbers.
 */
export const DEFAULT_TASK_ENGINE: TaskEngine = 'claude';
