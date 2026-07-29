/**
 * Registry of in-flight Claude Agent SDK sessions, keyed by runId, so an
 * external HTTP request (POST /api/tasks/:id/cancel) can stop a stage that is
 * actively mid-flight.
 *
 * Deliberately in-memory rather than DB-backed: only one server process ever
 * runs the scheduler (see scheduler/index.ts's own module-level `draining`
 * flag for the same pattern), so there's nothing to synchronize across
 * processes. A restart naturally drops every entry, which is correct — any
 * run that was mid-flight gets flipped back to 'paused' by the scheduler's
 * boot recovery anyway (see recoverOnBoot), and a cancel request against a
 * runId with no registered session just falls through to "already stopped."
 */

interface Session {
  interrupt: () => Promise<void>;
}

const sessions = new Map<string, Session>();
/**
 * runIds a cancel was requested for. Kept distinct from `sessions` because a
 * cancel can arrive in the brief window between stages, when nothing is
 * registered yet — the pipeline checks this set at the top of its next stage
 * and stops there instead of spending another stage's worth of tokens.
 */
const cancelledRuns = new Set<string>();

export function registerSession(runId: string, interrupt: () => Promise<void>): void {
  sessions.set(runId, { interrupt });
}

export function unregisterSession(runId: string): void {
  sessions.delete(runId);
}

export function isCancelled(runId: string): boolean {
  return cancelledRuns.has(runId);
}

/**
 * Requests cancellation of a run. Marks it cancelled (checked by the pipeline
 * loop regardless of timing) and, if a stage is actively in-flight right now,
 * interrupts it immediately via the same SDK mechanism already used to stop a
 * session that's about to spend overage credits.
 *
 * Returns whether an in-flight session was actually interrupted — informational
 * only; the caller shouldn't treat `false` as failure, since "no session
 * registered" just means the run will stop at its next stage boundary instead
 * of mid-stage.
 */
export function cancelRun(runId: string): boolean {
  cancelledRuns.add(runId);
  const session = sessions.get(runId);
  if (!session) return false;
  void session.interrupt().catch(() => {
    // Best-effort — if interrupt() itself throws, the stage's own error
    // handling still runs and isCancelled() still reports true either way.
  });
  return true;
}
