import {
  gateDisappeared,
  verdictGist,
  type ArtifactType,
  type DiffPayload,
  type RunVerification,
  type VerificationItem,
  type VerificationItemKey,
  type VerificationItemStatus,
  type VerificationLevel,
} from '@aiteam/shared';
import { listArtifactsByRun } from '../db/artifacts.js';
import type { RetryPassKind } from '../db/run-stages.js';
import type { StageDefinition } from '../presets/feature-dev.js';
import { hasIntegrityConcern, inspectRunChanges, secretsInCommits, type ChangeReport } from './change-checks.js';
import { truncate } from './context.js';
import { CODE_ARTIFACTS } from './publish.js';
import {
  dependenciesNotInstalled,
  gateState,
  presetWritesCode,
  securityFlagged,
  testGateBlockReason,
  typecheckState,
  type GateState,
} from './test-gate.js';
import { isAutoSkipped, parseBlocked, parseQaVerdict, parseReviewVerdict, type SummaryPayload } from './verdicts.js';
import { gitHeadSha } from './workspace-git.js';

/**
 * M62 검증 기록: whether a finished run may be called done, and what was
 * actually checked to say so. Everything comes from facts the server already
 * has — its own test runs, the verdict lines, the diff. No model call.
 */

export type ProblemKind =
  | 'secret'
  | 'tests'
  | 'typecheck'
  | 'integrity'
  | 'review-changes'
  | 'review-unknown'
  | 'qa'
  | 'security'
  | 'blocked'
  | 'no-change'
  | 'turn-limit';

export interface Verification {
  record: RunVerification;
  /**
   * Why it needs the owner, most important first. Empty unless the level is
   * needs-review. `ownerHint` is about the buttons on screen, so the engineer a
   * retry sends is not told it.
   */
  problems: Array<{ kind: ProblemKind; reason: string; ownerHint?: string }>;
  /** The problems as one stop reason ('' when there are none). */
  reason: string;
  /** The notification for a needs-review run, null otherwise. */
  notice: string | null;
  /** What 다시 시도 has to run again so that it does not just end the same way. */
  retry: RetryPassKind[];
}

export interface VerificationInput {
  runId: string;
  /** The preset's stages: whether the team writes code, and whether a lead reviews it. */
  stages: readonly StageDefinition[];
  /** The run's artifacts, oldest first — "approved after" is decided by this order. */
  artifacts: ReadonlyArray<{ type: ArtifactType; producedBy: string; payload?: unknown }>;
  /** null = the test gate is switched off. */
  gate: { tests: GateState; typecheck: GateState } | null;
  /** base..HEAD of the run. */
  changes: ChangeReport;
  /** A commit that would be pushed holds a secret the run's files no longer show. */
  secretInHistory: boolean;
  /** package.json has dependencies and the working folder has none installed. */
  missingInstall: boolean;
  createdAt?: string;
}

const HEADLINE: Record<ProblemKind, string> = {
  secret: '비밀값으로 보이는 내용이 들어갔어요',
  tests: '테스트가 통과하지 않아요',
  typecheck: '타입 검사가 통과하지 않아요',
  integrity: '테스트를 지우거나 약하게 만든 변경이 있어요',
  'review-changes': '팀장이 수정을 요구했어요',
  'review-unknown': '팀장 판정을 읽지 못했어요',
  qa: '테스트 담당(QA)이 실패라고 했어요',
  security: '보안 담당이 지적한 것이 있어요',
  blocked: '팀원이 다 못 했다고 알렸어요',
  'no-change': '바뀐 파일이 하나도 없어요',
  'turn-limit': '작업이 다 끝나지 않았을 수 있어요',
};

/** Problems with work that is otherwise finished; the rest mean it may not be. */
const DONE_BUT: ReadonlySet<ProblemKind> = new Set<ProblemKind>([
  'secret',
  'tests',
  'typecheck',
  'integrity',
  'review-changes',
  'review-unknown',
  'qa',
  'security',
]);

export const INSTALL_HINT = "폴더 설정의 '준비 명령'에 npm ci 같은 설치 명령을 넣으면 다음부터 확인해요.";
/** A retry does not undo a change the owner asked for — accepting it is the way out. */
export const INTENDED_CHANGE_HINT = "의도한 변경이면 '다시 시도' 말고 '받아들이기'를 누르세요.";

const BLOCKED_REASON_MAX = 150;

type Item = [VerificationItemStatus, string];

/** "…" for the first finding, "… 외 2건" when there are more. */
function firstOf(details: string[]): string {
  return details.length > 1 ? `${details[0]} (외 ${details.length - 1}건)` : details[0];
}

function testsItem(gate: VerificationInput['gate'], missingInstall: boolean): Item {
  if (!gate) return ['skipped', '테스트 확인이 꺼져 있어서 돌리지 않았어요.'];
  const { verdict, latest, baseline, flaky } = gate.tests;
  // Tests that did not pass with nothing installed: that is the first thing to fix.
  const install = missingInstall ? ` ${INSTALL_HINT}` : '';
  switch (verdict) {
    case 'passed':
      return flaky
        ? ['warn', '테스트가 한 번 실패했다가 다시 돌리니 통과했어요 — 흔들리는 테스트예요.']
        : ['ok', '서버가 테스트를 직접 돌려서 통과했어요.'];
    case 'regressed':
      return latest && gateDisappeared(latest, baseline)
        ? ['fail', `작업 전에 통과하던 테스트가 이제 실행되지 않아요.${install}`]
        : ['fail', `작업 전에는 통과하던 테스트가 지금은 실패해요.${install}`];
    case 'already-broken':
      return ['warn', `작업 전부터 테스트가 실패하고 있어서, 이번 결과는 테스트로 확인하지 못했어요.${install}`];
    case 'unknown-baseline':
      return ['warn', `테스트가 실패했는데 작업 전 결과가 없어, 이번 변경 때문인지 알 수 없어요.${install}`];
    case 'not-run':
      return ['warn', `테스트를 돌리지 못했어요.${install}`];
    case 'none':
      return ['skipped', '이 폴더에서 테스트 명령을 찾지 못해 돌리지 못했어요.'];
    case null:
      return ['skipped', '테스트를 돌린 기록이 없어요.'];
  }
}

/** null = the folder had no type check, so there is nothing to say. */
function typecheckItem(state: GateState | undefined): Item | null {
  if (!state?.verdict) return null;
  const { verdict, latest, baseline } = state;
  if (verdict === 'passed') return ['ok', '타입 검사도 통과했어요.'];
  if (verdict === 'regressed') {
    return latest && gateDisappeared(latest, baseline)
      ? ['fail', '작업 전에 통과하던 타입 검사가 이제 실행되지 않아요.']
      : ['fail', '작업 전에는 통과하던 타입 검사가 지금은 실패해요.'];
  }
  if (verdict === 'already-broken') return ['warn', '타입 검사는 작업 전부터 실패하고 있었어요.'];
  return ['warn', '타입 검사는 확인하지 못했어요.'];
}

/** The record for a finished run, or null for work that writes no code. Pure. */
export function buildVerification(input: VerificationInput): Verification | null {
  if (!presetWritesCode(input.stages)) return null;
  const { artifacts, gate, changes } = input;
  const payloadOf = (i: number) => artifacts[i]?.payload as SummaryPayload;
  const textOf = (i: number) => payloadOf(i)?.summary ?? '';
  const diffOf = (i: number) => artifacts[i].payload as (Partial<DiffPayload> & { turnLimit?: boolean }) | null;
  const lastIndexOf = (type: ArtifactType) => artifacts.map((a) => a.type).lastIndexOf(type);

  const codeAt = artifacts.map((_, i) => i).filter((i) => CODE_ARTIFACTS.has(artifacts[i].type));
  const files = new Set(codeAt.flatMap((i) => diffOf(i)?.filesChanged ?? []));
  const lastChange = codeAt.filter((i) => (diffOf(i)?.filesChanged?.length ?? 0) > 0).at(-1) ?? -1;

  // --- the lead -------------------------------------------------------------
  const reviewAt = lastIndexOf('review');
  const review = textOf(reviewAt);
  const skipped = (i: number) => isAutoSkipped(payloadOf(i));
  const reviewSkipped = reviewAt >= 0 && skipped(reviewAt);
  const verdict = reviewAt < 0 ? null : reviewSkipped ? 'approved' : parseReviewVerdict(review);
  /** A lead who really looked, approved, and did so after artifact `i`. */
  const approvedAfter = (i: number) => verdict === 'approved' && !reviewSkipped && reviewAt > i;

  // --- the other judges -------------------------------------------------------
  const qaAt = lastIndexOf('test-result');
  const qaSkipped = qaAt >= 0 && skipped(qaAt);
  const qa = qaAt >= 0 && !qaSkipped ? parseQaVerdict(textOf(qaAt)) : null;
  const securityAt = lastIndexOf('security-review');
  const securityConcern = securityAt >= 0 && securityFlagged(payloadOf(securityAt));

  // The reports that still stand: a later pass by the same engineer replaces
  // what it said — except a test fix, which only answers the failing test and so
  // replaces nothing but an earlier test fix.
  const standing = new Map<string, number>();
  for (const i of codeAt) {
    const who = artifacts[i].producedBy;
    const testFix = `${who} test-fix`;
    if (artifacts[i].type === 'test-fix') standing.set(testFix, i);
    else {
      standing.delete(testFix);
      standing.set(who, i);
    }
  }
  let blocked: { at: number; why: string } | null = null;
  for (const at of standing.values()) {
    const why = parseBlocked(textOf(at));
    if (why && (!blocked || at > blocked.at)) blocked = { at, why: truncate(why, BLOCKED_REASON_MAX) };
  }

  const noReview = reviewAt < 0;
  const turnLimit = [...standing.values()].some((i) => diffOf(i)?.turnLimit === true);
  const noChange = codeAt.length > 0 && files.size === 0;

  const findings = (test: (kind: string) => boolean) => changes.findings.filter((f) => test(f.kind));
  const secrets = findings((k) => k === 'secret');
  const weakened = findings((k) => k.startsWith('test-'));
  const libraries = findings((k) => k === 'new-dependency');
  const publicKeys = findings((k) => k === 'public-key');

  // --- what needs the owner, most important first ----------------------------
  const problems: Verification['problems'] = [];
  const add = (kind: ProblemKind, reason: string, ownerHint?: string) => problems.push({ kind, reason, ownerHint });

  if (secrets.length > 0) {
    add('secret', `비밀값으로 보이는 내용이 들어갔어요 (${secrets.map((f) => f.file).join(', ')}) — 코드에서 지우고 그 키는 새로 발급받아 주세요.`);
  }
  const testsBroke = gate?.tests.verdict === 'regressed';
  const typesBroke = gate?.typecheck.verdict === 'regressed';
  if (gate && (testsBroke || typesBroke)) {
    const fixTried = artifacts.some((a) => a.type === 'test-fix');
    add(testsBroke ? 'tests' : 'typecheck', testGateBlockReason(gate.tests, fixTried, gate.typecheck).trim());
  }
  if (hasIntegrityConcern(changes) && !approvedAfter(lastChange)) {
    add(
      'integrity',
      `테스트를 지우거나 약하게 만든 변경이 있는데 팀장 승인이 없어요 — ${firstOf(weakened.map((f) => f.detail))}`,
      // Not beside a secret or a broken check: accepting would take those in too.
      secrets.length > 0 || testsBroke || typesBroke ? undefined : INTENDED_CHANGE_HINT,
    );
  }
  if (verdict === 'needs-changes') {
    // The complaint, not the review: the whole thing used to be pasted in and
    // the actual problem sat past the cut-off (see shared/text.verdictGist).
    add(
      'review-changes',
      `팀장${testsBroke || typesBroke ? '도' : '이'} 수정을 요구했어요 — ${verdictGist(review) || truncate(review, 180)}`,
    );
  } else if (verdict === 'unknown') {
    add('review-unknown', "팀장 판정을 읽지 못했어요 — '다시 시도'를 누르면 팀장이 다시 봐요.");
  }
  if (qa === 'failed' && !approvedAfter(qaAt)) add('qa', '테스트 담당(QA)이 실패라고 했는데 팀장 승인이 없어요.');
  if (securityConcern && !approvedAfter(securityAt)) add('security', '보안 담당이 보완이 필요하다고 했는데 팀장 승인이 없어요.');
  if (blocked && !approvedAfter(blocked.at)) add('blocked', `팀원이 못 한 것이 있다고 알렸어요 — 막힘: ${blocked.why}`);
  // With no lead on the team, nobody else would notice an unfinished job.
  if (noReview && turnLimit) add('turn-limit', '작업이 턴(차례) 제한에 걸려 여기까지만 했어요 — 다 됐는지 확인해 주세요.');
  else if (noReview && noChange) add('no-change', '바뀐 파일이 하나도 없어요 — 요청이 반영됐는지 확인해 주세요.');

  // --- the items the owner reads ---------------------------------------------
  const items: VerificationItem[] = [];
  const item = (key: VerificationItemKey, entry: Item | null) => {
    if (entry) items.push({ key, status: entry[0], text: entry[1] });
  };

  item('tests', testsItem(gate, input.missingInstall));
  item('typecheck', typecheckItem(gate?.typecheck));
  item(
    'review',
    noReview
      ? ['skipped', '이번 팀 구성에는 팀장 검토가 없어요.']
      : reviewSkipped
        ? ['skipped', '변경이 작아 팀장 검토는 건너뛰었어요.']
        : verdict === 'needs-changes'
          ? ['fail', '팀장이 수정을 요구했어요.']
          : verdict === 'unknown'
            ? ['fail', '팀장 판정을 읽지 못했어요.']
            : reviewAt < lastChange
              ? // A retry's test fix, mostly. No extra session for it — the owner is told.
                ['warn', '팀장이 마지막 수정은 다시 보지 않았어요.']
              : ['ok', '팀장이 확인하고 승인했어요.'],
  );
  if (qaAt >= 0) {
    item(
      'qa',
      qaSkipped
        ? ['skipped', '변경이 작아 테스트 담당(QA) 확인은 건너뛰었어요.']
        : qa === 'passed'
          ? ['ok', '테스트 담당(QA)이 통과라고 했어요.']
          : qa === 'unknown'
            ? ['warn', '테스트 담당(QA)의 판정을 읽지 못했어요.']
            : approvedAfter(qaAt)
              ? ['warn', '테스트 담당(QA)은 실패라고 했지만, 그 뒤 팀장이 보고 승인했어요.']
              : ['fail', '테스트 담당(QA)이 실패라고 했어요.'],
    );
  }
  if (securityAt >= 0) {
    item(
      'security',
      skipped(securityAt)
        ? ['skipped', '바뀐 것이 없거나 작아 보안 점검은 건너뛰었어요.']
        : !securityConcern
          ? ['ok', '보안 점검에서 걸린 것이 없어요.']
          : approvedAfter(securityAt)
            ? ['warn', '보안 담당이 지적한 것이 있지만, 그 뒤 팀장이 보고 승인했어요.']
            : ['fail', '보안 담당이 보완이 필요하다고 했어요.'],
    );
  }
  item(
    'changes',
    blocked
      ? [approvedAfter(blocked.at) ? 'warn' : 'fail', `팀원이 '막힘'이라고 알렸어요: ${blocked.why}`]
      : noReview && turnLimit
        ? ['fail', '작업이 턴(차례) 제한에 걸려 여기까지만 했어요.']
        : noChange
          ? noReview
            ? ['fail', '바뀐 파일이 하나도 없어요.']
            : ['warn', '바뀐 파일이 없어요.']
          : ['ok', `파일 ${files.size}개를 고쳤어요.`],
  );
  item(
    'integrity',
    !changes.checked
      ? ['warn', '바뀐 내용을 자동으로 검사하지 못했어요 — 테스트 삭제·약화와 비밀값은 확인되지 않았어요.']
      : weakened.length === 0
        ? ['ok', '테스트를 지우거나 약하게 만든 흔적은 없어요.']
        : approvedAfter(lastChange)
          ? ['warn', `${firstOf(weakened.map((f) => f.detail))} 팀장이 보고 승인했어요.`]
          : ['fail', firstOf(weakened.map((f) => f.detail))],
  );
  if (libraries.length > 0) item('dependencies', ['warn', firstOf(libraries.map((f) => f.detail))]);
  if (publicKeys.length > 0) item('secrets', ['warn', firstOf(publicKeys.map((f) => f.detail))]);
  if (secrets.length > 0) item('secrets', ['fail', firstOf(secrets.map((f) => f.detail))]);
  else if (input.secretInHistory) {
    item('secrets', [
      'warn',
      '커밋 기록(앞 작업 것 포함)에 비밀값으로 보이는 내용이 남아 있어요. GitHub에는 올리지 않아요 — 그 키는 새로 발급받는 것이 안전해요.',
    ]);
  }

  const level: VerificationLevel =
    problems.length > 0 ? 'needs-review' : gate?.tests.verdict === 'passed' ? 'verified' : 'unverified';
  const top = problems[0]?.kind;
  const headline = top
    ? HEADLINE[top]
    : level === 'verified'
      ? '서버가 테스트를 직접 돌려서 통과했어요'
      : '다 만들었지만 테스트로는 확인하지 못했어요';

  return {
    record: { runId: input.runId, level, headline, items, createdAt: input.createdAt ?? new Date().toISOString() },
    problems,
    reason: problems.map((p) => (p.ownerHint ? `${p.reason} ${p.ownerHint}` : p.reason)).join(' · '),
    notice: top ? `${DONE_BUT.has(top) ? '다 했지만 ' : ''}${HEADLINE[top]} — 확인해 주세요 👀` : null,
    retry: retryPlan(
      problems.map((p) => p.kind),
      input.stages.some((s) => s.produces === 'review'),
    ),
  };
}

/**
 * A retry resumes the run and skips every finished stage, so for these
 * problems it has to be told what runs again. Broken tests and a lead asking
 * for changes already have their own fix passes (rework.grantOwnerRetry).
 */
function retryPlan(kinds: readonly ProblemKind[], hasLead: boolean): RetryPassKind[] {
  const has = (...wanted: ProblemKind[]) => wanted.some((k) => kinds.includes(k));
  if (hasLead) {
    // A secret stays a problem whatever the lead says: an engineer has to take it out.
    if (has('secret')) return ['fix', 'review'];
    if (has('review-unknown')) return ['review'];
    // Approved (or skipped) before what is at fault happened: the lead looks again.
    return !has('review-changes') && has('integrity', 'qa', 'security', 'blocked') ? ['review'] : [];
  }
  const passes: RetryPassKind[] = [];
  if (has('secret', 'integrity', 'qa', 'security', 'blocked', 'no-change', 'turn-limit')) passes.push('fix');
  if (has('qa')) passes.push('test-result');
  if (has('security')) passes.push('security-review');
  return passes;
}

/** buildVerification() fed from the database and the working folder, as they are now. */
export function judgeRun(p: {
  runId: string;
  cwd: string;
  /** The commit the run started from (run_bases) — the owner's own unsaved work is below it. */
  runBase: string;
  stages: readonly StageDefinition[];
  gateOn: boolean;
}): Verification | null {
  if (!presetWritesCode(p.stages)) return null;
  const headSha = gitHeadSha(p.cwd);
  const changes = inspectRunChanges(p.cwd, p.runBase, headSha);
  return buildVerification({
    runId: p.runId,
    stages: p.stages,
    artifacts: listArtifactsByRun(p.runId),
    gate: p.gateOn ? { tests: gateState(p.runId), typecheck: typecheckState(p.runId) } : null,
    changes,
    secretInHistory:
      !changes.findings.some((f) => f.kind === 'secret') && secretsInCommits(p.cwd, p.runBase, headSha) === 'found',
    missingInstall: dependenciesNotInstalled(p.cwd),
  });
}
