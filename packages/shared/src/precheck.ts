import { z } from 'zod';
import { TASK_ENGINES } from './task.js';

/**
 * M59 제출 순간 점검: what the team cannot do, found by plain rules (no model
 * call) the moment a task is handed over — so "커밋하고 푸시해줘" is flagged
 * while the owner is still at the keyboard, not discovered at 3am when the
 * push is refused. A warning never blocks: the owner decides.
 *
 * - push:     the team commits, but never pushes.
 * - deploy:   no deploying, publishing or releasing.
 * - secret:   no reading or filling in API keys, .env, tokens.
 * - internet: no web search or opening sites.
 * - command:  a command the team is not allowed to run.
 */
export const PRECHECK_CODES = ['push', 'deploy', 'secret', 'internet', 'command'] as const;
export type PrecheckCode = (typeof PRECHECK_CODES)[number];

export interface PrecheckWarning {
  code: PrecheckCode;
  /** One sentence for the owner, in plain words. */
  message: string;
}

/** POST /api/tasks/precheck body — what the new-task card has filled in so far. */
export const taskPrecheckRequestSchema = z.object({
  prompt: z.string().trim().min(1, '무엇을 할지 먼저 적어주세요'),
  preset: z.string().optional(),
  planFirst: z.boolean().optional(),
  solo: z.boolean().optional(),
  workspacePath: z.string().optional(),
  engine: z.enum(TASK_ENGINES).optional(),
});
export type TaskPrecheckRequest = z.infer<typeof taskPrecheckRequestSchema>;

/**
 * POST /api/tasks/precheck answer: who would work on it (the same planner the
 * scheduler uses, so the preview is what runs) and what the team can't do.
 */
export interface TaskPrecheck {
  /** null for a preset the owner picked by name — it is not classified. */
  kind: 'ui' | 'backend' | 'fullstack' | 'build' | null;
  size: 'small' | 'medium' | 'large' | null;
  /** Why this team, in one or two plain sentences. */
  reason: string;
  /** Stage names in order, e.g. ['pm', 'backend', 'techlead']. */
  stages: string[];
  warnings: PrecheckWarning[];
}
