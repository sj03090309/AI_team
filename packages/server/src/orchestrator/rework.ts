import type { ArtifactType, DiffPayload } from '@aiteam/shared';
import { listArtifactsByRun } from '../db/artifacts.js';
import { grantRetryPass, hasRetryPass, type RetryPassKind } from '../db/run-stages.js';
import { getVerificationRetry } from '../db/verification.js';
import type { StageDefinition } from '../presets/feature-dev.js';
import { findCodeRefs, layersOfFiles } from '../presets/signals.js';
import { buildTestFixStage, serverCheckBroken } from './test-gate.js';
import { parseReviewVerdict } from './verdicts.js';

/**
 * Detects a tech-lead verdict that asks for changes. A run used to just STOP
 * at "조건부 승인 — fix this bug then merge", leaving the named bug sitting in
 * the workspace for a human to notice; unattended, nobody ever did. One
 * automatic fix pass closes that loop. Deliberately capped at one — a
 * review/fix ping-pong overnight is exactly how a quota disappears.
 */
export function verdictNeedsRework(reviewText: string): boolean {
  return parseReviewVerdict(reviewText) === 'needs-changes';
}

/** A numbered finding, the shape the tech lead is told to write (techlead.md). */
const NUMBERED_FINDING = /^[\s#>*_-]*\d+[.)]\s/;

/**
 * Whether a rejection is clearly about the screen engineer's work only: every
 * numbered finding names a file, and every file the review names anywhere was
 * changed by the screen stage and not by the server stage. Anything less —
 * no file, a file nobody changed, a shared one, a cut-off report — is not
 * clear enough, and the fix stays where it always went.
 */
function findingsAreUiOnly(review: string, uiFiles: readonly string[], serverFiles: readonly string[]): boolean {
  // Cut short (see context.truncate): a server finding may be in the lost part.
  if (/…\s*$/m.test(review)) return false;

  // The pipeline's own note about what the reviewing session wrote is not a finding.
  const said = review.replace(/^\(Workspace files touched: .*$/m, '');
  const findings: string[] = [];
  let open = false;
  for (const line of said.split(/\r?\n/)) {
    if (NUMBERED_FINDING.test(line)) {
      findings.push(line);
      open = true;
    } else if (line.trim() === '' || /^\s*-\s*\[/.test(line)) open = false;
    else if (open) findings[findings.length - 1] += `\n${line}`;
  }
  if (findings.length === 0 || findings.some((f) => findCodeRefs(f).files.length === 0)) return false;

  return findCodeRefs(said).files.every((ref) => {
    const path = ref.replace(/^\.\//, '');
    // A bare "index.ts" or "app.js" could be either side's.
    if (!path.includes('/') && !layersOfFiles([path])?.ui) return false;
    const named = (f: string) =>
      f === path || f.endsWith(`/${path}`) || (path.startsWith('/') && path.endsWith(`/${f}`));
    return uiFiles.some(named) && !serverFiles.some(named);
  });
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
 * how a night's quota disappears. The owner's 다시 시도 on rejected work is
 * what grants one more (M61, `loop.extraPass`) — and that pass continues from
 * the previous one instead of replacing it.
 *
 * The other thing a resume can find (M61): the fix is done but the re-review
 * never finished (a rate limit, a crash, a failed stage). Then the re-review
 * alone is what is owed. It used to be dropped — the rework artifact existed,
 * so nothing was scheduled, the run ended on the verdict written *before* the
 * fix, and the owner's next 다시 시도 threw the fix away and paid for it again.
 */
export function maybeScheduleRework(
  stages: StageDefinition[],
  artifactsByType: ReadonlyMap<ArtifactType, unknown>,
  stageDef: StageDefinition,
  payload: unknown,
  loop: ReworkLoopState,
): void {
  if (stageDef.produces !== 'review') return;
  // At most one fix pass per invocation, whatever was granted.
  if (stages.some((s) => s.produces === 'rework')) return;

  const summary = (payload as { summary?: string } | null)?.summary ?? '';
  const changed = (type: ArtifactType): string[] =>
    (artifactsByType.get(type) as { payload?: Partial<DiffPayload> } | undefined)?.payload?.filesChanged ?? [];
  const uiStage = stages.find((s) => s.produces === 'ui-diff');
  // With both engineers in the run, screen-only findings go to the screen one.
  const codeStage =
    (findingsAreUiOnly(summary, changed('ui-diff'), changed('diff')) ? uiStage : undefined) ??
    stages.find((s) => s.produces === 'diff') ??
    uiStage;
  if (!codeStage) return;
  // The reviewer has to exist to be asked again; without it the fix would
  // land with nobody confirming it.
  const reviewStage = stages.find((s) => s.produces === 'review');
  if (!reviewStage) return;
  const at = stages.indexOf(stageDef);
  const hadRework = artifactsByType.has('rework');

  if (hadRework && loop.awaitsReview) {
    if (stages.some((s, i) => i > at && s.produces === 'review')) return;
    stages.push(reReviewStage(reviewStage));
    keepDirectionLast(stages, at);
    console.log('[pipeline] 재작업은 끝났는데 재검토가 없어요 — 재검토부터 이어서 해요');
    return;
  }
  if (hadRework && !loop.extraPass) return;
  if (!verdictNeedsRework(summary)) return;

  const consumes: ArtifactType[] = ['review'];
  if (artifactsByType.has('diff')) consumes.push('diff');
  if (artifactsByType.has('ui-diff')) consumes.push('ui-diff');
  // A granted second pass sees the first one's report, and is not skipped as
  // already produced: its artifact is a new one, next to the first.
  if (hadRework) consumes.push('rework');
  stages.push({
    stage: codeStage.stage,
    consumes,
    produces: 'rework',
    permissionMode: 'acceptEdits',
    maxTurns: 24,
    ...(hadRework ? { rerun: true } : {}),
  });

  // And have the lead look again (M44). Without this the run ends on the
  // review that triggered the rework — a verdict written *before* the fix
  // existed — so a task the engineer actually repaired still reported
  // 봐주세요, and the reason shown to the owner described bugs that were no
  // longer there. The re-check is what turns "we handed your complaint back"
  // into "we fixed it and confirmed".
  //
  // Bounded by construction: one rework per invocation, so this appends at
  // most one extra review. The stale verdict is dropped so the stage actually
  // runs instead of being skipped as already-produced.
  stages.push(reReviewStage(reviewStage));

  keepDirectionLast(stages, at);

  console.log(
    hadRework
      ? `[pipeline] 다시 시도 — "${codeStage.stage}"가 지난 재작업에 이어서 한 번 더 고친 뒤 재검토`
      : `[pipeline] 리뷰가 수정을 요구 — "${codeStage.stage}"에게 재작업 1회 배정 후 재검토`,
  );
}

/** The tech lead looking again, at the fix this time. */
function reReviewStage(reviewStage: StageDefinition): StageDefinition {
  return {
    stage: reviewStage.stage,
    rerun: true,
    consumes: [...new Set<ArtifactType>([...reviewStage.consumes, 'rework'])],
    produces: 'review',
    permissionMode: reviewStage.permissionMode,
    maxTurns: reviewStage.maxTurns,
  };
}

// --- M61 다시 시도는 이어서 ---------------------------------------------------------

/** Where the run's review↔fix loop stands, as the pipeline tracks it while it goes. */
export interface ReworkLoopState {
  /** A rework pass finished and no review has been written since — the re-review is owed. */
  awaitsReview: boolean;
  /** The owner granted one more rework pass (다시 시도 on rejected work) that is not used yet. */
  extraPass: boolean;
}

type TypedArtifact = { type: ArtifactType; payload?: unknown };

/** The latest rework is newer than the latest review. `artifacts` in the order they were made. */
export function reworkAwaitsReview(artifacts: readonly TypedArtifact[]): boolean {
  let rework = -1;
  let review = -1;
  artifacts.forEach((a, i) => {
    if (a.type === 'rework') rework = i;
    else if (a.type === 'review') review = i;
  });
  return rework > review;
}

/**
 * Whether the owner's 다시 시도 on this run should grant one more rework pass:
 * the engineer already had theirs, and the review written after it still asks
 * for changes. Before any rework the first pass is not capped yet, and a fix
 * nobody reviewed gets its review without being asked — neither needs a grant.
 */
export function reworkPassWanted(artifacts: readonly TypedArtifact[]): boolean {
  if (!artifacts.some((a) => a.type === 'rework')) return false;
  if (reworkAwaitsReview(artifacts)) return false;
  const review = [...artifacts].reverse().find((a) => a.type === 'review');
  return verdictNeedsRework((review?.payload as { summary?: string } | null)?.summary ?? '');
}

export const PRIOR_REWORK_HEADING = '## 지난 재작업에 이어서 하는 차례예요';

/**
 * What a granted second pass is told about the first (M61): it is already in
 * the code, where, and that the job is what the newest review still asks for —
 * not the whole fix again. The first pass's own report is a parent artifact
 * already; this is only the part a summary cannot say.
 */
export function renderPriorRework(previous: Partial<DiffPayload> | null | undefined): string {
  const files = previous?.filesChanged ?? [];
  const shown = files.slice(0, 20);
  const more = files.length - shown.length;
  const where =
    previous?.commitSha && previous.commitSha !== previous.baseSha
      ? `커밋 \`${previous.commitSha.slice(0, 10)}\`` +
        (shown.length ? ` (바뀐 파일: ${shown.join(', ')}${more > 0 ? ` 외 ${more}개` : ''})` : '')
      : '지금 폴더';
  return [
    PRIOR_REWORK_HEADING,
    `지난번 재작업은 이미 코드에 들어가 있어요 — ${where}. 그 뒤 팀장이 다시 봤고, 위의 최신 리뷰가 아직 남았다고 한 점이에요. 오너가 한 번 더 고치라고 다시 시도를 눌렀어요.`,
    '- 처음부터 다시 하지 마세요. 지난 재작업은 그대로 두고, 최신 리뷰가 아직 지적하는 것만 고치세요.',
    '- 지난 재작업을 되돌리거나 같은 변경을 다시 넣지 마세요. 먼저 지금 폴더 상태를 확인하세요.',
  ].join('\n');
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

/**
 * The owner clicked 다시 시도 on a rejected (봐주세요) run (M61): open one more
 * pass of each capped fix loop that is actually what stands in the way — the
 * rework when the newest review still rejects the fixed code, the test fix
 * when the server's tests or type check still end broken, and (M62) whatever
 * the last verification says has to run again. Nothing is deleted: the previous
 * pass stays as an artifact and in git, and the new pass continues from it.
 * Returns the kinds granted.
 */
export function grantOwnerRetry(runId: string): RetryPassKind[] {
  const artifacts = listArtifactsByRun(runId);
  const granted: RetryPassKind[] = [];
  if (reworkPassWanted(artifacts) && grantRetryPass(runId, 'rework')) granted.push('rework');
  if (artifacts.some((a) => a.type === 'test-fix') && serverCheckBroken(runId)) {
    if (grantRetryPass(runId, 'test-fix')) granted.push('test-fix');
  }
  for (const kind of getVerificationRetry(runId)) {
    if (grantRetryPass(runId, kind)) granted.push(kind);
  }
  return granted;
}

// --- M62: the passes a verification asks for -----------------------------------------

/** A judge a retry can have look again, and has not yet. */
export function rerunGranted(runId: string, produces: ArtifactType): boolean {
  return (
    (produces === 'review' || produces === 'security-review' || produces === 'test-result') &&
    hasRetryPass(runId, produces)
  );
}

/**
 * The stage list of a run being retried: the judges it has to hear from again
 * run despite their artifacts, and a granted engineer pass goes in right after
 * the last stage that writes code — so the tests and the judges see its work.
 * A copy of `stages` unchanged when nothing was granted.
 */
export function withOwnerRetry(
  stages: readonly StageDefinition[],
  artifacts: ReadonlyMap<ArtifactType, { payload: unknown }>,
  granted: (kind: RetryPassKind) => boolean,
): StageDefinition[] {
  const engineer = granted('fix') ? buildTestFixStage(stages, stages.length, artifacts) : null;
  const fixed = engineer !== null || artifacts.has('rework');
  const out = stages.map((s): StageDefinition => {
    const again =
      (s.produces === 'review' || s.produces === 'security-review' || s.produces === 'test-result') &&
      granted(s.produces);
    if (!again) return s;
    return { ...s, rerun: true, consumes: fixed ? [...new Set<ArtifactType>([...s.consumes, 'rework'])] : s.consumes };
  });
  if (!engineer) return out;
  const seen = (['diff', 'ui-diff', 'rework', 'review', 'security-review', 'test-result'] as const).filter((t) =>
    artifacts.has(t),
  );
  const lastCode = out.map((s) => s.produces === 'diff' || s.produces === 'ui-diff').lastIndexOf(true);
  out.splice(lastCode + 1, 0, { ...engineer, produces: 'rework', consumes: seen, rerun: true });
  return out;
}

export const OWNER_FIX_HEADING = '## 오너가 다시 시도를 눌렀어요 — 아래를 해결해 주세요';

/** What the retry's engineer pass is told: what the last check found. */
export function renderOwnerFix(reasons: readonly string[]): string {
  return [
    OWNER_FIX_HEADING,
    ...reasons.map((r) => `- ${r.replace(/\s+/g, ' ')}`),
    '지금 폴더 상태를 먼저 확인하고, 걸린 것만 해결하세요. 이미 된 부분은 다시 만들지 않아요.',
    '테스트를 지우거나 약하게 만들어 통과시키지 마세요. 비밀값은 코드에서 지우고(값은 환경 변수나 git에 올리지 않는 설정 파일로), 보고에도 그 값을 옮겨 적지 마세요.',
    '할 수 없거나 걸린 것이 틀렸다고 보면 `막힘: 이유` 한 줄을 남기세요.',
  ].join('\n');
}
