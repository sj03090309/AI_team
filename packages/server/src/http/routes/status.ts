import type { FastifyInstance } from 'fastify';
import { reloadOAuthToken } from '../../config.js';
import { getQuotaState, rolloverWindowIfElapsed } from '../../db/quota.js';
import { getAuthHalt, resumeAfterAuthFix } from '../../scheduler/index.js';
import { codexStatus } from '../../engine/codex-agent.js';
import { claudeCodeStatus } from '../../engine/login-status.js';
import { diskState } from '../../power/disk.js';
import { currentUsageGate, currentUsageReading } from '../../scheduler/usage-gate.js';

export function registerStatusRoutes(app: FastifyInstance): void {
  // --- M8: quota / sleep state (read-only snapshot for the dashboard) ---
  // Rolls the window over first, so the dashboard never shows a spent window
  // whose reset time has already passed (see db/quota.ts).
  app.get('/api/quota', async () => {
    const codex = getQuotaState('codex');
    return {
      ...rolloverWindowIfElapsed(),
      authHalt: getAuthHalt(),
      disk: diskState(),
      codex: { sleeping: codex.sleeping, sleepUntil: codex.sleepUntil, windowTokensUsed: codex.windowTokensUsed },
      // M59: how much of the plan window Claude said is used, and whether new stages are held back.
      usageReading: currentUsageReading(),
      usageGate: currentUsageGate(),
    };
  });

  /** Which coding agents can take work (M51) — the task form offers only these. */
  app.get('/api/engines', async (request) => {
    const refresh = (request.query as { refresh?: string }).refresh === '1';
    const [codex, claude] = await Promise.all([codexStatus(refresh), claudeCodeStatus(refresh)]);
    return {
      claude: { ready: claude.ready, reason: claude.reason, installed: claude.installed, login: claude.login },
      codex: { ready: codex.ready, reason: codex.reason, login: codex.login },
    };
  });

  /**
   * "다시 확인" after fixing an expired login (M46): re-reads the token from
   * .env and lets the queue move again, without a terminal restart.
   */
  app.post('/api/scheduler/resume', async () => {
    return resumeAfterAuthFix(reloadOAuthToken);
  });
}
