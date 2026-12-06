import type { ArtifactType } from '@aiteam/shared';
import type { StageDefinition } from '../presets/feature-dev.js';

/**
 * Detects a tech-lead verdict that asks for changes. A run used to just STOP
 * at "조건부 승인 — fix this bug then merge", leaving the named bug sitting in
 * the workspace for a human to notice; unattended, nobody ever did. One
 * automatic fix pass closes that loop. Deliberately capped at one — a
 * review/fix ping-pong overnight is exactly how a quota disappears.
 */
export function verdictNeedsRework(reviewText: string): boolean {
  const head = reviewText.slice(0, 600);
  return /반려/.test(head) || /조건부\s*승인/.test(head);
}

/**
 * Closes the review loop: if the tech lead asked for changes, hand the
 * findings straight back to the engineer who wrote the code instead of
 * ending the run with a known bug still in the workspace.
 *
 * Called from BOTH paths a review stage can take — freshly run, and skipped
 * because a previous invocation already produced it. The second case is what
 * a 다시 시도 on a rejected task is made of, and it used to fall through
 * without ever asking this question.
 *
 * Still capped at one pass: `rework` in artifactsByType means the engineer
 * already had their turn on this run, and an unbounded review↔fix loop is
 * how a night's quota disappears.
 */
export function maybeScheduleRework(
  stages: StageDefinition[],
  artifactsByType: ReadonlyMap<ArtifactType, unknown>,
  stageDef: StageDefinition,
  payload: unknown,
): void {
  if (stageDef.produces !== 'review') return;
  if (artifactsByType.has('rework')) return;
  if (stages.some((s) => s.produces === 'rework')) return;
  if (!verdictNeedsRework((payload as { summary?: string } | null)?.summary ?? '')) return;

  const codeStage =
    stages.find((s) => s.produces === 'diff') ?? stages.find((s) => s.produces === 'ui-diff');
  if (!codeStage) return;
  // The reviewer has to exist to be asked again; without it the fix would
  // land with nobody confirming it.
  const reviewStage = stages.find((s) => s.produces === 'review');
  if (!reviewStage) return;

  const consumes: ArtifactType[] = ['review'];
  if (artifactsByType.has('diff')) consumes.push('diff');
  if (artifactsByType.has('ui-diff')) consumes.push('ui-diff');
  stages.push({
    stage: codeStage.stage,
    consumes,
    produces: 'rework',
    permissionMode: 'acceptEdits',
    maxTurns: 24,
  });

  // And have the lead look again (M44). Without this the run ends on the
  // review that triggered the rework — a verdict written *before* the fix
  // existed — so a task the engineer actually repaired still reported
  // 봐주세요, and the reason shown to the owner described bugs that were no
  // longer there. The re-check is what turns "we handed your complaint back"
  // into "we fixed it and confirmed".
  //
  // Bounded by construction: rework runs at most once per run, so this
  // appends at most one extra review. The stale verdict is dropped so the
  // stage actually runs instead of being skipped as already-produced.
  stages.push({
    stage: reviewStage.stage,
    rerun: true,
    consumes: [...new Set<ArtifactType>([...reviewStage.consumes, 'rework'])],
    produces: 'review',
    permissionMode: reviewStage.permissionMode,
    maxTurns: reviewStage.maxTurns,
  });

  keepDirectionLast(stages, stages.indexOf(stageDef));

  console.log(
    `[pipeline] 리뷰가 수정을 요구 — "${codeStage.stage}"에게 재작업 1회 배정 후 재검토`,
  );
}

/**
 * The CEO's direction check judges the finished work (M60), so it moves
 * behind the rework and the second review that were just appended. Left where
 * the preset put it, it ran between the rejected review and the fix: a
 * verdict on code about to change, read later by follow-ups as "the last
 * word" on the task.
 *
 * Only a CEO stage still ahead of the review being handled is moved — one
 * already behind it has run (or been skipped as done), and moving it would
 * shift the loop's position.
 */
function keepDirectionLast(stages: StageDefinition[], reviewAt: number): void {
  if (reviewAt === -1) return;
  const at = stages.findIndex((s, i) => i > reviewAt && s.produces === 'direction');
  if (at === -1 || at === stages.length - 1) return;
  const [direction] = stages.splice(at, 1);
  stages.push(direction);
}
