import type { FastifyInstance } from 'fastify';
import { registerAssistantRoutes } from './routes/assistant.js';
import { registerBacklogRoutes } from './routes/backlog.js';
import { registerCountsRoutes } from './routes/counts.js';
import { registerForecastRoutes } from './routes/forecast.js';
import { registerLocalMergeRoutes } from './routes/local-merge.js';
import { registerPhoneNotifyRoutes } from './routes/phone-notify.js';
import { registerPlanApprovalRoutes } from './routes/plan-approval.js';
import { registerQuestionRoutes } from './routes/questions.js';
import { registerReviewCommentRoutes } from './routes/review-comments.js';
import { registerRunRoutes } from './routes/runs.js';
import { registerScheduleRoutes } from './routes/schedules.js';
import { registerStageRoutes } from './routes/stages.js';
import { registerStatusRoutes } from './routes/status.js';
import { registerTaskRoutes } from './routes/tasks.js';
import { registerWorkspaceRoutes } from './routes/workspaces.js';
import { registerWorkspaceSettingsRoutes } from './routes/workspace-settings.js';
import { registerUsageYieldRoutes } from './routes/usage-yield.js';

/**
 * Registers all HTTP routes on the given fastify instance.
 *
 * POST /api/runs's MVP concurrency policy (only one run 'queued'/'running' at
 * a time, 409 otherwise) is unchanged from M4 — this legacy manual-trigger
 * path (always targets the single fixed config.workspacePath, no task row)
 * never moved into the task queue. Since M12 the scheduler itself no longer
 * shares this exact check — it now runs up to config.maxConcurrentRuns
 * DISTINCT workspaces at once via its own in-memory tracking (see
 * scheduler/index.ts) — but findActiveRun() still returns non-undefined
 * whenever ANY workspace is active queue-side, so this endpoint conservatively
 * stays blocked during that window too. That's stricter than strictly
 * necessary but safe, and fine for a path the current UI doesn't even call.
 */
export function registerHttpRoutes(app: FastifyInstance): void {
  registerRunRoutes(app);
  registerTaskRoutes(app);
  registerReviewCommentRoutes(app);
  registerLocalMergeRoutes(app);
  registerPlanApprovalRoutes(app);
  registerStageRoutes(app);
  registerWorkspaceRoutes(app);
  registerBacklogRoutes(app);
  registerCountsRoutes(app);
  registerAssistantRoutes(app);
  registerStatusRoutes(app);
  registerForecastRoutes(app);
  registerPhoneNotifyRoutes(app);
  registerScheduleRoutes(app);
  registerWorkspaceSettingsRoutes(app);
  registerUsageYieldRoutes(app);
  registerQuestionRoutes(app);
}
