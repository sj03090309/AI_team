import { randomUUID } from 'node:crypto';
import {
  DEFAULT_TASK_ENGINE,
  stageKo,
  verdictGist,
  type ArtifactType,
  type DiffPayload,
  type Run,
  type RunStatus,
  type TaskEngine,
  type TaskHoldReason,
  type VerificationLevel,
  type WsEvent,
} from '@aiteam/shared';
import { loadAgentDefinition } from '../agents/loader.js';
import { config } from '../config.js';
import { insertArtifact, listArtifactsByRun } from '../db/artifacts.js';
import { insertBacklogItem } from '../db/backlog.js';
import { setLedgerArtifactId } from '../db/ledger.js';
import { getQuotaState } from '../db/quota.js';
import { errorMessage } from '../errors.js';
import {
  getRun,
  insertRun,
  updateRunCurrentStage,
  updateRunLastPauseReason,
  updateRunStatus,
} from '../db/runs.js';
import { renderImageNote, stageSeesImages, type StageImage } from '../attachments/index.js';
import { runAgentStage } from '../engine/claude-agent.js';
import { applySteerNotes } from '../engine/steer-prompt.js';
import {
  buildAgentInput,
  readRepoGuide,
  renderResumeNotes,
  renderRunChanges,
  renderSessionResume,
  summaryCapFor,
  truncate,
  type ParentArtifactRef,
} from './context.js';
import {
  ensureGitWorkspace,
  gitCheckpoint,
  gitDiff,
  gitHeadSha,
} from './workspace-git.js';
import { buildDifficultyPreset, type MissionPreset, type StageDefinition } from '../presets/feature-dev.js';
import { assessWorkload, enforceModelPolicy, resolveModel, WORKLOAD_UPGRADED_ARTIFACTS } from '../router/index.js';
import { renderPrinciplesForPrompt } from '../owner/profile.js';
import { addLessons, extractLessons, renderLessonsForPrompt } from '../owner/lessons.js';
import { renderTrendsForPrompt } from '../owner/trends.js';
import { hasIntegrityConcern, inspectRunChanges, renderChangeFindingsForReviewer } from './change-checks.js';
import { keepVerdictLines, parseQaVerdict, type SummaryPayload } from './verdicts.js';
import { judgeRun } from './verification.js';
import { deleteVerification, saveVerification } from '../db/verification.js';
import { appendOwnerNote, consumePlanNote, peekPlanNote, PLAN_PAUSE_REASON } from './plan-gate.js';
import { parseOrigin } from '../git/github.js';
import { CODE_ARTIFACTS, publishIfApproved, PublishBlockedError, SecretBlockedError } from './publish.js';
import {
  maybeScheduleRework,
  renderOwnerFix,
  renderPriorRework,
  rerunGranted,
  reworkAwaitsReview,
  verdictNeedsRework,
  withOwnerRetry,
  type ReworkLoopState,
} from './rework.js';
import { stageCheckpoint, stageCommitMessage, unwatchRunFolder, watchRunFolder, withStageLog } from './stage-log.js';
import { recordUsage } from '../wallet/index.js';
import { getWorkspaceSettings } from '../db/workspace-settings.js';
import { appendFolderSettings, prepareFreshRun } from './folder-prep.js';
import { maybeCaptureRunScreen } from './capture.js';
import { usageGateBeforeStage } from '../scheduler/usage-gate.js';
import {
  consumeResumeNotes,
  hasRetryPass,
  listPendingResumeNotes,
  setRunBaseSha,
  setRunOrigin,
  useRetryPasses,
} from '../db/run-stages.js';
import {
  checkpointInterruptedStage,
  collectRunChanges,
  resolveRunBase,
  resumableSessionId,
  resumeBaseSha,
} from './handoff.js';
import {
  agentCanRunTestCommand,
  autoSkipSummary,
  countChangedLines,
  gateState,
  isGateBoundary,
  measureFolderTests,
  measureFolderTypecheck,
  presetWritesCode,
  recordTestMeasurement,
  renderGateFixPrompt,
  renderTestGateForReviewer,
  securityFlagged,
  testGateCheckpoint,
  testGateEnabled,
  typecheckState,
  type GateContext,
  type TestMeasurement,
} from './test-gate.js';

// Re-exported so callers that import these from pipeline.ts keep working.
export { publishRun, runChangedFiles } from './publish.js';

export interface CreateRunParams {
  task: string;
  preset: MissionPreset;
  tokenBudget?: number;
  costBudgetUsd?: number;
}

/**
 * Synchronously creates the `runs` row (status -> 'running') with
 * config-resolved defaults applied. Split out from runPipeline() so the HTTP
 * layer can create the row and return its id to the client *before* kicking
 * off the (potentially long-running) pipeline in the background.
 *
 * `costBudgetUsd` is vestigial as of M6 (dollar-budget halting was removed —
 * see wallet/index.ts) but the `runs.cost_budget_usd` column is still
 * NOT NULL, so it defaults to 0 when not supplied. Left as-is pending an M7
 * schema cleanup, since db/schema.sql wasn't in this milestone's file list.
 */
export function createRun(params: CreateRunParams): Run {
  const runId = randomUUID();
  const tokenBudget = params.tokenBudget ?? config.defaultTokenBudget;
  const costBudgetUsd = params.costBudgetUsd ?? 0;
  insertRun({ id: runId, preset: params.preset.name, task: params.task, tokenBudget, costBudgetUsd });
  updateRunStatus(runId, 'running');
  return getRun(runId)!;
}

export interface RunPipelineParams {
  /** Id of an existing 'running' run row — create it first via createRun(). */
  runId: string;
  task: string;
  /**
   * The owner's own words when `task` carries more (a follow-up's earlier
   * context) — what the Opus/Sonnet choice is judged on (M59). Omitted = `task`.
   */
  request?: string;
  preset: MissionPreset;
  /** Absolute path to an existing git repository the agents will actually read/write in. */
  workspacePath: string;
  /**
   * Where the agents and git actually work, when that is not `workspacePath`
   * itself — an isolated task's git worktree (M55). `workspacePath` stays the
   * project's identity (lessons, backlog); this is only the directory.
   */
  cwd?: string;
  /** Called for every pipeline event; wired to the WS broadcast in M4. No-op if omitted. */
  onEvent?: (event: WsEvent) => void;
  /** Coding agent for every stage of this run (M51). Claude by default. */
  engine?: TaskEngine;
  /**
   * M55-④ "계획 먼저": stop right after the planning stage (the one that
   * produces the 'plan' spec) finishes, before any later stage starts. Only a
   * planning stage that actually RAN in this invocation stops the run — one
   * skipped on resume already had its say, which is what keeps an approved
   * plan from stopping the run a second time.
   */
  holdAfterPlan?: boolean;
  /**
   * Pictures the owner attached to the task (M59 사진 첨부). Each stage is told
   * they exist; only the stages attachments/stageSeesImages picks are shown them.
   */
  images?: readonly StageImage[];
}

export interface RunPipelineResult {
  runId: string;
  status: RunStatus;
  /** Unix seconds when a rate-limit pause is expected to clear, if known. Only set when status === 'paused'. */
  resetsAt?: number;
  /**
   * True when the run stopped because of an authentication failure (expired /
   * revoked CLAUDE_CODE_OAUTH_TOKEN) rather than a rate limit or generic
   * error. The scheduler treats this specially: it must NOT sleep-and-retry
   * (that would silently fail every queued task overnight) — it halts and
   * surfaces the problem instead. See scheduler/index.ts.
   */
  authError?: boolean;
  /** Human-readable reason, populated on failed/paused results for logging & the UI. */
  reason?: string;
  /**
   * Whether the work may be called done, set only when the pipeline ran to the
   * end (M17; M62: see orchestrator/verification.ts). 'rejected' means every
   * stage completed but something needs the owner — the scheduler turns that
   * into a 'needs-review' task rather than 'completed', so a night of work
   * can't report eight successes when three were not.
   */
  verdict?: 'approved' | 'rejected';
  /** M62: how far the result was checked; absent for work that writes no code. */
  level?: VerificationLevel;
  /** M62: with level 'needs-review', the notification in the owner's words. */
  notice?: string;
  /**
   * With verdict 'rejected' (M59): the server's own check ended broken — tests
   * (or, M62, a type check) that passed before the team started fail now. Lets
   * the queue say "테스트가 통과하지 않아요" instead of blaming the tech lead.
   */
  testsFailed?: boolean;
  /**
   * Set with status 'paused' when the run stopped for the owner rather than for
   * a rate limit (M55-④). The scheduler must park the task on this hold instead
   * of sleeping and retrying — nothing resumes it until the owner approves.
   */
  hold?: TaskHoldReason;
}

/**
 * How much of an engineer's closing report a code artifact keeps. The chat
 * shows it in full; the next stage gets the shorter per-type cap from
 * context.summaryCapFor.
 */
const CODE_REPORT_MAX_CHARS = 4000;
/** Read-only stages whose summary carries a verdict line the server reads (M62). */
const VERDICT_ARTIFACTS: ReadonlySet<ArtifactType> = new Set<ArtifactType>(['review', 'security-review', 'test-result']);

/**
 * How far past its stated tokenBudget a run may go before that number stops
 * being an estimate and starts being a real stop condition (M12).
 *
 * `tokenBudget` used to be pure decoration: stored, shown on the dashboard,
 * never checked (verified — nothing in this file or the scheduler ever read
 * it against tokensUsed). Deliberately NOT a hard cap at 1x, though: a Pro
 * subscription has no per-token cost, this tool exists specifically to run
 * unattended overnight, and a real task legitimately running somewhat over
 * its estimate is normal, not a problem — pausing every such run and waiting
 * for a human to say "continue anyway" would defeat the one thing this
 * product is for. 5x is a runaway signal instead: a stage stuck re-reading
 * the same files, looping tool calls, or otherwise not making the progress
 * its token spend implies. That's worth stopping FOR REAL (not a resumable
 * pause — the same stage retried would likely repeat the same loop) and
 * surfacing clearly, rather than quietly burning through the whole window.
 */
const RUNAWAY_BUDGET_MULTIPLIER = 5;
/** How much a cache-read token counts toward the runaway check — see runawayTokens. */
const RUNAWAY_CACHE_READ_WEIGHT = 0.1;

/**
 * Pulls `- [개선] 제목 :: 상세` lines out of a stage's report into backlog
 * items. This is what makes a finished run leave behind a to-do list instead
 * of a wall of prose nobody re-reads — the owner asked to be able to come
 * back and improve things later, and that only works if "later" has a queue.
 */
function collectBacklogItems(
  text: string,
  source: string,
  runId: string,
  workspacePath: string,
): number {
  let filed = 0;
  for (const line of text.split('\n')) {
    const match = /^\s*[-*]\s*\[개선\]\s*(.+?)\s*::\s*(.+)$/.exec(line);
    if (!match) continue;
    const title = match[1].trim().slice(0, 120);
    const detail = match[2].trim().slice(0, 2000);
    if (!title || !detail) continue;
    insertBacklogItem({ title, detail, source, runId, workspacePath });
    filed += 1;
  }
  return filed;
}

// Git plumbing for the per-stage checkpoints lives in workspace-git.ts.
/**
 * Runs a mission preset's stages in order (e.g. planner -> coder -> reviewer
 * for feature-dev) as real agentic (tool-using) Claude Code sessions scoped
 * to `workspacePath`. Each stage sees only short summaries of its parent
 * artifacts + the task description (see orchestrator/context.ts) — full
 * detail lives in the workspace itself, which the agent reads directly.
 *
 * Every stage gets a git checkpoint: HEAD before -> commit (if anything
 * changed) -> HEAD after. On a clean success this becomes the stage's
 * artifact (a 'diff' artifact for stages that produce one; folded into the
 * semantic text summary otherwise). On an auth error, rate limit, or any
 * other failure mid-stage, a `[wip] ...` checkpoint commit is still made so
 * partial work is never lost uncommitted, before the run stops.
 */
export async function runPipeline(params: RunPipelineParams): Promise<RunPipelineResult> {
  watchRunFolder(params.runId, params.cwd ?? params.workspacePath);
  try {
    return await runStages(params);
  } finally {
    // The tests after the last stage run the project's code too.
    try {
      unwatchRunFolder(params.runId);
    } catch (err) {
      console.warn(`[pipeline] 안쪽 git 저장소를 확인하지 못했어요 (run ${params.runId}): ${errorMessage(err)}`);
    }
  }
}

async function runStages(params: RunPipelineParams): Promise<RunPipelineResult> {
  const { runId, task, preset } = params;
  // The directory every stage and git command works in (a worktree, for an
  // isolated task) — and, separately, which project it is, because lessons and
  // the backlog belong to the project and must not be filed under a worktree
  // path that is deleted when the task is.
  const workspacePath = params.cwd ?? params.workspacePath;
  const projectPath = params.workspacePath;
  const engine: TaskEngine = params.engine ?? DEFAULT_TASK_ENGINE;
  // Every stage event also lands in stage_times (M55-⑦) — see stage-log.ts.
  const emit = withStageLog(runId, params.onEvent ?? (() => {}));

  const run = getRun(runId);
  if (!run) {
    throw new Error(
      `runPipeline: no run row found for id "${runId}" — call createRun() first (see http/routes.ts)`,
    );
  }

  // M62: whatever an earlier pass verified no longer describes this run.
  deleteVerification(runId);

  emit({
    type: 'run-started',
    runId,
    preset: preset.name,
    task,
    tokenBudget: run.tokenBudget,
    costBudgetUsd: run.costBudgetUsd,
    createdAt: run.createdAt,
    stages: preset.stages.map((s) => s.stage),
  });

  let headSha: string;
  try {
    headSha = ensureGitWorkspace(workspacePath);
  } catch (err) {
    return failRun(
      runId,
      emit,
      `작업 폴더를 git 저장소로 쓸 수 없어요 (${workspacePath}) · ${errorMessage(err)}`,
    );
  }

  // M59 test gate: only for work that writes code, and only while switched on.
  const gateOn = testGateEnabled() && presetWritesCode(preset.stages);
  const gateCtx: GateContext = {
    runId,
    cwd: workspacePath,
    savedCommand: () => getWorkspaceSettings(projectPath).testCommand,
  };

  // M56 ⑥⑨: a FRESH run (nothing has run yet — not a resume, not a retry past
  // its first stage) gets the folder's setup command and the "before"
  // screenshot. Before the baseline commit, so whatever setup changes in the
  // folder is fenced off with the owner's own work, not blamed on an agent.
  const fresh = listArtifactsByRun(runId).length === 0 && run.currentStage == null;
  let baselineTests: TestMeasurement | null = null;
  let baselineTypes: TestMeasurement | null = null;
  if (fresh) {
    const prep = await prepareFreshRun({ runId, cwd: workspacePath, settings: getWorkspaceSettings(projectPath) });
    if (!prep.ok) return failRun(runId, emit, prep.reason);
    // M59: the folder's tests as the team found them, so a test that was
    // already broken is never blamed on the team. Before the baseline commit,
    // like the setup command: whatever the test run leaves behind is fenced
    // off with the owner's own work.
    if (gateOn) {
      baselineTests = await measureFolderTests(gateCtx);
      if (baselineTests.result.status === 'cancelled') return cancelBetweenStages(runId, emit, '테스트를 돌리는 중에 취소했어요');
      // M62: and its type check, compared on its own.
      baselineTypes = await measureFolderTypecheck(gateCtx);
      if (baselineTypes.result.status === 'cancelled') return cancelBetweenStages(runId, emit, '타입 검사를 돌리는 중에 취소했어요');
    }
  }

  // The user's own uncommitted work must never be swallowed into an agent's
  // stage commit (`git add -A` per stage sweeps everything). Fence it off in
  // its own baseline commit first, so agent commits contain only agent
  // changes and the user's work is trivially identifiable afterwards. On
  // resume this is a no-op (the [wip]/stage checkpoints left nothing dirty).
  // M59-E: a queued task never gets here with the owner's unsaved work in the
  // folder itself — the scheduler moves it to its own worktree first (see
  // moveOffDirtyFolder), so in the owner's folder this only fences off what
  // the setup command or the test run left, or the owner's work when no
  // worktree could be made.
  try {
    const baseline = gitCheckpoint(workspacePath, '[aiteam] baseline — 실행 전 기존 변경 보존');
    if (baseline.committed) headSha = gitHeadSha(workspacePath);
  } catch (err) {
    return failRun(runId, emit, `작업 전에 폴더에 있던 변경을 따로 저장하지 못했어요 · ${errorMessage(err)}`);
  }

  // M59 인수인계: where this run's own commits begin — what review stages are
  // shown as "the change" — and the baseline test result, pinned to it.
  if (fresh) setRunBaseSha(runId, headSha);
  // Before any agent runs: where this folder's work is allowed to be pushed.
  const origin = parseOrigin(workspacePath);
  if (origin) setRunOrigin(runId, `${origin.owner}/${origin.repo}`);
  const runBase = resolveRunBase(runId, workspacePath, headSha);
  if (baselineTests) recordTestMeasurement(runId, 'baseline', baselineTests, headSha);
  if (baselineTypes) recordTestMeasurement(runId, 'baseline', baselineTypes, headSha);
  // The folder's own CLAUDE.md (or AGENTS.md), handed to every stage as
  // reference text — neither engine loads it by itself (see context.ts).
  const repoGuide =
    readRepoGuide(workspacePath) ?? (projectPath !== workspacePath ? readRepoGuide(projectPath) : null);

  const difficultyPreset = buildDifficultyPreset(preset);

  // Artifacts produced so far, keyed by type — this linear pipeline produces
  // at most one artifact per type, so a map is sufficient for parent lookup.
  const artifactsByType = new Map<ArtifactType, { id: string; producedBy: string; payload: unknown }>();

  // M8 resume: a run paused mid-pipeline already has artifacts (and git
  // commits) for the stages it finished before the rate limit hit. Reload
  // them so this (re-)invocation skips those stages and continues from the
  // first one that hasn't produced its artifact yet.
  const existingArtifacts = listArtifactsByRun(runId);
  for (const existing of existingArtifacts) {
    artifactsByType.set(existing.type, {
      id: existing.id,
      producedBy: existing.producedBy,
      payload: existing.payload,
    });
  }

  // M61: where the review↔fix loop stood when this invocation began, kept
  // current as stages finish below. A rework the last invocation finished but
  // nobody reviewed is owed its review — not a second fix.
  let reworkPendingReview = reworkAwaitsReview(existingArtifacts);
  const reworkLoop = (): ReworkLoopState => ({
    awaitsReview: reworkPendingReview,
    extraPass: hasRetryPass(runId, 'rework'),
  });
  // A new artifact moves the loop: a finished fix pass waits for its review
  // (and spends whatever 다시 시도 granted for it); a review answers it.
  const noteProduced = (produces: ArtifactType): void => {
    if (produces === 'review') reworkPendingReview = false;
    if (produces === 'rework') reworkPendingReview = true;
    // A finished pass or look spends whatever a retry granted for it.
    if (
      produces === 'rework' ||
      produces === 'test-fix' ||
      produces === 'review' ||
      produces === 'security-review' ||
      produces === 'test-result'
    ) {
      useRetryPasses(runId, produces);
    }
    // M62: the engineer pass a retry opened for what the last verification found.
    if (produces === 'rework') useRetryPasses(runId, 'fix');
  };

  // Mutable: a rejected review appends one fix stage (see maybeScheduleRework).
  // M62: a retry may add an engineer pass and have the judges look again.
  const stages: StageDefinition[] = withOwnerRetry(preset.stages, artifactsByType, (kind) => hasRetryPass(runId, kind));
  const judge = () => judgeRun({ runId, cwd: workspacePath, runBase, stages: preset.stages, gateOn });

  // One step past the last stage on purpose: the end of the line is a test
  // gate checkpoint too (a small task is one engineer and nothing after it).
  for (let stageIndex = 0; stageIndex <= stages.length; stageIndex++) {
    const atEnd = stageIndex === stages.length;
    // M59 test gate: before anyone reviews finished code, and at the very end.
    // A test the run broke sends its engineer back once (the spliced-in stage
    // runs next, and this checkpoint, reached again, re-checks the fix).
    if (gateOn && (atEnd || isGateBoundary(stages, stageIndex))) {
      const step = await testGateCheckpoint({
        ctx: gateCtx,
        headSha: gitHeadSha(workspacePath),
        stages,
        upTo: stageIndex,
        artifacts: artifactsByType,
      });
      if (step.kind === 'cancelled') return cancelBetweenStages(runId, emit, '테스트를 돌리는 중에 취소했어요');
      if (step.kind === 'fix') {
        stages.splice(stageIndex, 0, step.stage);
        stageIndex -= 1;
        continue;
      }
    }
    if (atEnd) break;

    const stageDef = stages[stageIndex];
    const agent = loadAgentDefinition(stageDef.stage);
    if (!agent) {
      return failRun(runId, emit, `${stageKo(stageDef.stage)} 설정 파일(.claude/agents)을 찾지 못했어요`);
    }

    // Already completed in a prior (pre-pause) invocation — skip without
    // spending any tokens. Its artifact is already in artifactsByType (loaded
    // above) so downstream stages can still consume it as a parent.
    if (artifactsByType.has(stageDef.produces) && !stageDef.rerun) {
      emit({
        type: 'stage-completed',
        runId,
        stage: stageDef.stage,
        agent: agent.name,
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
      // A skipped stage still has to be able to open the rework loop (M41).
      // The loop used to live only on the path a stage takes after actually
      // running, so resuming a rejected task skipped the review — the one
      // stage whose verdict schedules the rework — and the run walked straight
      // to the same 반려 it started with. Every 다시 시도 on a rejected task
      // therefore finished in about two seconds having changed nothing, which
      // from the outside is indistinguishable from the button being dead.
      maybeScheduleRework(stages, artifactsByType, stageDef, artifactsByType.get(stageDef.produces)?.payload, reworkLoop());
      continue;
    }

    // Concurrent-workspace guard (M12): Claude Pro/Max rate limits are
    // account-wide, not per-workspace, so a sibling run discovering the
    // window is exhausted must stop every OTHER run too, not just its own.
    // Checked at each stage boundary (never mid-stage) so this never cuts off
    // an in-flight agentic session — the next stage just doesn't start.
    // Per engine (M51): Claude's limit and Codex's are different accounts, so
    // only a sibling on the SAME engine running out stops this run.
    const quotaNow = getQuotaState(engine);
    if (quotaNow.sleeping && quotaNow.activeRunId !== runId) {
      const reason = `다른 작업이 ${engine === 'codex' ? 'Codex' : 'Claude'} 사용량 한도에 걸려서 같이 쉬는 중이에요 — 한도가 풀리면 이어서 해요`;
      updateRunStatus(runId, 'paused');
      updateRunLastPauseReason(runId, reason);
      emit({ type: 'run-halted', runId, reason, haltedAt: new Date().toISOString() });
      return { runId, status: 'paused', reason };
    }

    updateRunCurrentStage(runId, stageDef.stage);

    const resolved = resolveModel(
      { stage: stageDef.stage, agentDefaultModel: agent.defaultModel, preset: difficultyPreset },
      config.models,
    );

    // 작업양에 맞는 자동 선택: the first implementation pass gets Opus when
    // the task is architecture-sized, Sonnet otherwise. Verification/planning
    // stages and the fix passes (rework, test-fix) always stay on Sonnet —
    // reviewing or patching heavy work is much cheaper than producing it (M60).
    let chosenTier = resolved.tier;
    if (WORKLOAD_UPGRADED_ARTIFACTS.has(stageDef.produces)) {
      const spec = artifactsByType.get('plan');
      const specChars = ((spec?.payload as { summary?: string } | null)?.summary ?? '').length;
      if (assessWorkload(params.request ?? task, specChars) === 'heavy') chosenTier = 'opus';
    }

    // Hard policy: never Fable, never haiku — Sonnet floor, Opus ceiling.
    const { tier, modelId: claudeModelId } = enforceModelPolicy(chosenTier, config.models);
    // The routing tier is shared, but a Codex session never runs on the
    // Claude model id. Do not invent the SDK's unspecified default model.
    const modelId = engine === 'codex'
      ? process.env.CODEX_MODEL?.trim() || 'codex-cli-default'
      : claudeModelId;
    if (tier !== resolved.tier) {
      console.log(`[pipeline] stage "${stageDef.stage}" model: ${resolved.tier} -> ${tier} (workload policy)`);
    }

    // M59: leave the owner their share / no big build into the window's end — see scheduler/usage-gate.ts.
    const usageHold = await usageGateBeforeStage({
      runId,
      engine,
      stage: stageDef.stage,
      tier,
      implementation: CODE_ARTIFACTS.has(stageDef.produces),
      emit,
    });
    if (usageHold) return usageHold;

    emit({
      type: 'stage-started',
      runId,
      stage: stageDef.stage,
      agent: agent.name,
      status: 'running',
      startedAt: new Date().toISOString(),
    });

    const parentEntries = stageDef.consumes.map((type) => {
      const parent = artifactsByType.get(type);
      if (!parent) {
        throw new Error(
          `runPipeline: stage "${stageDef.stage}" expects a "${type}" parent artifact but none was produced yet`,
        );
      }
      return { type, id: parent.id, producedBy: parent.producedBy, payload: parent.payload };
    });
    const parentArtifacts: ParentArtifactRef[] = parentEntries.map(
      ({ type, producedBy, payload }) => ({ type, producedBy, payload }),
    );

    // M62: what the whole change did to the tests, libraries and secrets —
    // checked by code, before the lead is asked (or skipped).
    const changeReport =
      stageDef.produces === 'review' ? inspectRunChanges(workspacePath, runBase, gitHeadSha(workspacePath)) : null;

    // Quota saver: verification stages (QA, security, tech-lead review) each
    // cost a full agentic session (system prompt + tool schemas + exploration
    // turns) even when the diff they would examine is a handful of lines —
    // more tokens spent checking than were spent writing. Small enough, and
    // the session is skipped with a stand-in summary; the git checkpoint still
    // allows a human look in the morning. The rules (sizes, the server's test
    // result, a security flag) live in one place: test-gate.autoSkipSummary.
    {
      const codePayloads = [...artifactsByType]
        .filter(([type]) => CODE_ARTIFACTS.has(type))
        .map(([, a]) => a.payload as DiffPayload & { turnLimit?: boolean });
      const gateNow = gateOn ? gateState(runId) : null;
      const summaryOf = (type: ArtifactType) =>
        (artifactsByType.get(type)?.payload as { summary?: string } | undefined)?.summary ?? '';
      // A judge the owner's retry sent back is never skipped: that look is the point.
      const skipSummary = rerunGranted(runId, stageDef.produces) ? null : autoSkipSummary({
        produces: stageDef.produces,
        hasCode: codePayloads.length > 0,
        changedLines: countChangedLines(codePayloads.map((p) => p.patch ?? '')),
        gate: gateNow ? { verdict: gateNow.verdict, command: gateNow.latest?.command ?? '' } : null,
        typecheckBroke: gateOn && typecheckState(runId).verdict === 'regressed',
        // M62: a rework's re-review is never skipped — it answers a rejection.
        reReview: stageDef.produces === 'review' && artifactsByType.has('rework'),
        securityConcern: securityFlagged(artifactsByType.get('security-review')?.payload as SummaryPayload),
        qaFailed: parseQaVerdict(summaryOf('test-result')) === 'failed',
        // A secret counts too: with a lead looking, a rework can take it out.
        integrityConcern:
          changeReport !== null &&
          (hasIntegrityConcern(changeReport) || changeReport.findings.some((f) => f.kind === 'secret')),
        changesUnchecked: changeReport?.checked === false,
        turnLimit: codePayloads.some((p) => p.turnLimit === true),
      });
      if (skipSummary) {
        const artifactId = randomUUID();
        // Marked as the server's own words: an agent's report can open with "자동 승인" too.
        const payload = { summary: skipSummary, autoSkipped: true };
        const artifact = insertArtifact({
          id: artifactId,
          runId,
          type: stageDef.produces,
          producedBy: agent.name,
          parentIds: parentEntries.map((p) => p.id),
          payload,
        });
        artifactsByType.set(stageDef.produces, { id: artifactId, producedBy: agent.name, payload });
        noteProduced(stageDef.produces);
        emit({
          type: 'artifact-created',
          runId,
          artifactId,
          artifactType: artifact.type,
          producedBy: artifact.producedBy,
          createdAt: artifact.createdAt,
        });
        emit({
          type: 'stage-completed',
          runId,
          stage: stageDef.stage,
          agent: agent.name,
          status: 'completed',
          completedAt: new Date().toISOString(),
        });
        continue;
      }
    }

    // Two injections make the team grow:
    // - CEO judges against the OWNER's principles (not generic best practice).
    // - EVERY agent sees the lessons relevant to its own craft in this project.
    //   This used to go to the PM alone, which meant the engineers who actually
    //   make the mistakes never saw what the team had already learned; a spec
    //   is a poor place to relay "the frontend keeps forgetting focus states".
    let stageSystemPrompt = agent.systemPrompt;
    if (stageDef.stage === 'ceo') {
      stageSystemPrompt = `${stageSystemPrompt}\n\n${renderPrinciplesForPrompt()}`;
    }
    const lessons = renderLessonsForPrompt(stageDef.stage, projectPath);
    if (lessons) stageSystemPrompt = `${stageSystemPrompt}\n\n${lessons}`;
    // ...and what this teammate concluded about their own field while idle
    // (M16). Separate from lessons: those are earned on this repo, these are
    // craft-level and already carry a stance. See owner/trends.ts.
    const trends = renderTrendsForPrompt(stageDef.stage);
    if (trends) stageSystemPrompt = `${stageSystemPrompt}\n\n${trends}`;

    const built = buildAgentInput({
      systemPrompt: stageSystemPrompt,
      task,
      parentArtifacts,
      repoGuide,
    });
    const { systemPrompt } = built;
    // M55-④: the owner's note from approving/revising the plan rides along with
    // the first stage that really runs afterwards, and is cleared only once that
    // stage finishes — a stage cut short by a rate limit gets it again.
    const planNote = peekPlanNote(runId);
    // M56 ⑨: the folder's rules (and, for code stages, its test command).
    const folderSettings = getWorkspaceSettings(projectPath);
    let promptText = appendFolderSettings(
      appendOwnerNote(built.promptText, planNote),
      folderSettings,
      stageDef.stage,
      {
        testCommandAgentBlocked:
          folderSettings.testCommand.trim() !== '' && !agentCanRunTestCommand(workspacePath, folderSettings.testCommand),
      },
    );

    // M59 인수인계: what this stage gets beyond its parents' summaries.
    const handoff: string[] = [];
    if (REVIEWS_RUN_CHANGES.has(stageDef.produces)) {
      // The run's whole change, not `HEAD~1` (one stage's commit).
      try {
        handoff.push(renderRunChanges(collectRunChanges(workspacePath, runBase, gitHeadSha(workspacePath))));
      } catch (err) {
        console.warn(`[pipeline] 이번 작업의 변경 범위를 읽지 못했어요 (run ${runId}): ${errorMessage(err)}`);
      }
    }
    if (gateOn && (stageDef.produces === 'review' || stageDef.produces === 'test-result')) {
      const gateText = renderTestGateForReviewer(gateState(runId), artifactsByType.has('test-fix'), typecheckState(runId));
      if (gateText) handoff.push(gateText);
    }
    if (stageDef.produces === 'test-fix') {
      const fixText = renderGateFixPrompt([gateState(runId), typecheckState(runId)], (command) =>
        agentCanRunTestCommand(workspacePath, command),
      );
      if (fixText) handoff.push(fixText);
    }
    if (changeReport) {
      const findings = renderChangeFindingsForReviewer(changeReport);
      if (findings) handoff.push(findings);
      else if (!changeReport.checked) {
        handoff.push('## 자동 검사를 하지 못했어요\n테스트를 지우거나 약하게 만들지 않았는지, 비밀값이 들어가지 않았는지 직접 확인하세요.');
      }
    }
    if (stageDef.produces === 'rework') {
      // M62: a retry for what the verification found, not for the lead's complaint.
      if (hasRetryPass(runId, 'fix')) {
        handoff.push(renderOwnerFix(judge()?.problems.map((p) => p.reason) ?? []));
      } else if (artifactsByType.has('rework')) {
        // M61: a second fix pass the owner's 다시 시도 granted builds on the first.
        handoff.push(renderPriorRework(artifactsByType.get('rework')?.payload as Partial<DiffPayload> | undefined));
      }
    }
    // A stage that was cut off before continues from its [wip] commit, and its
    // finished diff starts where the first attempt did — not just the last part.
    const resumeNotes = listPendingResumeNotes(runId, stageDef.stage, stageDef.produces);
    if (resumeNotes.length > 0) handoff.push(renderResumeNotes(resumeNotes));
    if (handoff.length > 0) promptText = `${promptText}\n\n${handoff.join('\n\n')}`;

    // M59 사진 첨부: every stage hears that pictures exist; the ones whose job
    // needs them (see stageSeesImages) get the pictures themselves.
    const images = params.images ?? [];
    const showImages = images.length > 0 && stageSeesImages(stageDef.produces);
    if (images.length > 0) promptText = `${promptText}\n\n${renderImageNote(images, showImages)}`;

    const baseSha = resumeBaseSha(workspacePath, resumeNotes, headSha);

    // M55 ③: what the owner added while the run was going goes in here.
    const stagePrompt = applySteerNotes({ runId, stage: stageDef.stage, promptText, emit });
    // M60: cut off by a rate limit or a dropped connection, a Claude stage
    // continues its own conversation instead of re-reading everything from
    // zero. The engine falls back to `stagePrompt` when that conversation is
    // gone. Notes the owner sent are repeated in the continuation too (the
    // second call only re-lists what the first one handed to this stage).
    const resumeSession = engine === 'claude' ? resumableSessionId(resumeNotes) : null;
    const resume = resumeSession
      ? {
          sessionId: resumeSession,
          promptText: applySteerNotes({ runId, stage: stageDef.stage, promptText: renderSessionResume(resumeNotes) }),
        }
      : undefined;

    const result = await runAgentStage({
      stage: stageDef.stage,
      systemPrompt,
      promptText: stagePrompt,
      resume,
      modelId,
      cwd: workspacePath,
      maxTurns: stageDef.maxTurns,
      permissionMode: stageDef.permissionMode,
      runId,
      role: agent.name,
      engine,
      tier: tier === 'opus' ? 'opus' : 'sonnet',
      // M59: notes taken mid-stage and questions to the owner are announced here.
      onEvent: emit,
      images: showImages ? images : undefined,
    });

    const { ledgerEntry } = recordUsage({
      runId,
      engine,
      agent: agent.name,
      modelTier: tier,
      modelId,
      usage: result.usage,
      totalCostUsd: result.totalCostUsd,
    });

    // For every way this stage can stop part-way below: what to hand the
    // attempt that resumes it (M59 — see handoff.checkpointInterruptedStage).
    const interrupted = {
      runId,
      cwd: workspacePath,
      stage: stageDef.stage,
      produces: stageDef.produces,
      attemptBase: baseSha,
      report: result.report || result.text,
      sessionId: result.sessionId ?? null,
    };

    const afterUsageRun = getRun(runId);
    if (afterUsageRun) {
      emit({
        type: 'budget-updated',
        runId,
        tokensUsed: afterUsageRun.tokensUsed,
        tokenBudget: afterUsageRun.tokenBudget,
        costUsedUsd: afterUsageRun.costUsedUsd,
        costBudgetUsd: afterUsageRun.costBudgetUsd,
      });
    }

    // Runaway budget (M12) — checked right after cancellation (an explicit
    // cancel always wins) and before every other stage-result branch, since a
    // stage that ALSO reports success/error is still a runaway if it blew
    // way past its estimate getting there. See RUNAWAY_BUDGET_MULTIPLIER.
    //
    // Measured on THIS stage's own spend, not the run's running total (M38).
    // Comparing the cumulative figure meant a seven-stage task tripped the
    // guard by simply having seven stages: pm 145k + designer 169k + backend
    // 639k already sat at 953k of the 1M line, so the next stage to run —
    // whatever it was, however well-behaved — pushed it over and got blamed
    // for "using 1,506,573 tokens" when its own spend was 553k. A real
    // observed failure: a stock-dashboard build died at the security review
    // with that message, and the security engineer had done nothing wrong.
    // The thing this guard exists to catch is one stage stuck in a loop, so
    // one stage is what it has to measure.
    const stageTokens =
      result.usage.inputTokens +
      result.usage.outputTokens +
      result.usage.cacheReadTokens +
      result.usage.cacheWriteTokens;
    // Cache reads are discounted for this check only. Every turn of a session
    // re-reads its whole context from cache, so a long, honest implementation
    // stage piles them up by the million — a real opus backend stage hit
    // ~2.4M that way while doing exactly its job. A stage stuck in a loop shows
    // up in *fresh* tokens: new file contents read, new output written.
    const runawayTokens =
      result.usage.inputTokens +
      result.usage.outputTokens +
      result.usage.cacheWriteTokens +
      Math.round(result.usage.cacheReadTokens * RUNAWAY_CACHE_READ_WEIGHT);

    if (
      !result.cancelled &&
      afterUsageRun &&
      afterUsageRun.tokenBudget > 0 &&
      runawayTokens > afterUsageRun.tokenBudget * RUNAWAY_BUDGET_MULTIPLIER
    ) {
      checkpointInterruptedStage({
        ...interrupted,
        message: `[wip] ${stageDef.stage} (stopped: over budget)`,
        reason: 'over-budget',
      });
      emit({
        type: 'stage-completed',
        runId,
        stage: stageDef.stage,
        agent: agent.name,
        status: 'failed',
        completedAt: new Date().toISOString(),
      });
      return failRun(
        runId,
        emit,
        `${stageKo(stageDef.stage)}(${stageDef.stage}) 차례가 혼자 ${stageTokens.toLocaleString()} 토큰을 썼어요 — ` +
          `예산 ${afterUsageRun.tokenBudget.toLocaleString()}의 ${RUNAWAY_BUDGET_MULTIPLIER}배가 넘습니다. ` +
          `같은 파일을 반복해서 읽는 등 갇힌 것으로 보고 멈췄어요 ` +
          `(이 작업 전체 누적 ${afterUsageRun.tokensUsed.toLocaleString()}).`,
      );
    }

    // Cancelled by the owner (M12) — checked before every other outcome so a
    // cancel mid-stage can never be misread as a rate limit or a generic
    // failure. Still checkpoint whatever partial work exists; a cancelled run
    // stops where it was asked to, not with uncommitted changes sitting in
    // the workspace.
    if (result.cancelled) {
      checkpointInterruptedStage({ ...interrupted, message: `[wip] ${stageDef.stage} (cancelled)`, reason: 'cancelled' });
      emit({
        type: 'stage-completed',
        runId,
        stage: stageDef.stage,
        agent: agent.name,
        status: 'failed',
        completedAt: new Date().toISOString(),
      });
      const reason = `${stageKo(stageDef.stage)} 차례에서 취소했어요`;
      updateRunStatus(runId, 'cancelled');
      updateRunLastPauseReason(runId, reason);
      emit({ type: 'run-completed', runId, status: 'cancelled', completedAt: new Date().toISOString() });
      return { runId, status: 'cancelled', reason };
    }

    // Auth failure: not resolved by waiting, so this is a hard stop (distinct
    // from a rate limit, which pauses and can resume later — see M8).
    if (result.authError) {
      checkpointInterruptedStage({ ...interrupted, message: `[wip] ${stageDef.stage} (stopped: auth error)`, reason: 'auth' });
      emit({
        type: 'stage-completed',
        runId,
        stage: stageDef.stage,
        agent: agent.name,
        status: 'failed',
        completedAt: new Date().toISOString(),
      });
      const reason =
        engine === 'codex'
          ? `Codex 로그인 문제로 멈췄어요 (${stageKo(stageDef.stage)} 차례) — ${result.errorDetail ?? '상세 없음'}`
          : `로그인이 풀려서 멈췄어요 (${stageKo(stageDef.stage)} 차례) — ` +
            `터미널에서 claude setup-token으로 새 열쇠를 받아 .env에 넣어주세요 · ${result.errorDetail ?? '상세 없음'}`;
      failRun(runId, emit, reason);
      return { runId, status: 'failed', authError: true, reason };
    }

    // Rate limit: pause, resumable later. Still checkpoint whatever partial
    // work exists so nothing sits uncommitted.
    // Only a rejection: 'allowed_warning' is a request that went through.
    if (result.rateLimit?.status === 'rejected') {
      checkpointInterruptedStage({
        ...interrupted,
        message: `[wip] ${stageDef.stage} (paused: rate limited)`,
        reason: 'rate-limit',
      });
      const resetsAt = result.rateLimit.resetsAt ?? undefined;
      emit({
        type: 'stage-completed',
        runId,
        stage: stageDef.stage,
        agent: agent.name,
        status: 'failed',
        completedAt: new Date().toISOString(),
      });
      emit({
        type: 'run-halted',
        runId,
        reason: `사용량 한도에 걸렸어요 (${stageKo(stageDef.stage)} 차례)`,
        haltedAt: new Date().toISOString(),
        resetsAt,
      });
      // 'paused' is a real persisted RunStatus as of M7 (previously mapped to
      // 'halted' as a workaround before it existed) — see shared/src/run.ts.
      const reason = `${engine === 'codex' ? 'Codex' : 'Claude'} 사용량 한도에 걸려 쉬는 중이에요 (${stageKo(stageDef.stage)} 차례) — 한도가 풀리면 이어서 해요`;
      updateRunStatus(runId, 'paused');
      updateRunLastPauseReason(runId, reason);
      return { runId, status: 'paused', resetsAt, reason };
    }

    // A dropped connection is not a failed task. Overnight this is the most
    // likely interruption of all — the laptop sleeps, Wi-Fi drops, upstream
    // returns 503 — and treating it as a hard failure would permanently kill
    // work that just needed to be retried. Pause with no resetsAt so the
    // scheduler's exponential backoff (1m/5m/15m/30m/60m) picks it back up.
    if (result.isError && result.transientError) {
      checkpointInterruptedStage({
        ...interrupted,
        message: `[wip] ${stageDef.stage} (paused: connection lost)`,
        reason: 'connection',
      });
      emit({
        type: 'stage-completed',
        runId,
        stage: stageDef.stage,
        agent: agent.name,
        status: 'failed',
        completedAt: new Date().toISOString(),
      });
      const reason =
        `연결이 끊겨서 멈췄어요 (${stageKo(stageDef.stage)} 차례) — 잠시 뒤 저절로 다시 시도해요 · ` +
        `${result.errorDetail ?? '상세 없음'}`;
      emit({ type: 'run-halted', runId, reason, haltedAt: new Date().toISOString() });
      updateRunStatus(runId, 'paused');
      updateRunLastPauseReason(runId, reason);
      return { runId, status: 'paused', reason };
    }

    // Running out of turns is a soft stop, not a failure: an agentic session
    // usually has already done most of the job (and written real files) by the
    // time the cap bites, so keep the work, note it, and let the next stage
    // pick up from there. Verified against a real run where planner hit the
    // cap at 6 turns and the whole run was thrown away.
    const softStop = result.isError && result.maxTurnsReached;

    // Any other failure (execution error, etc).
    if (result.isError && !softStop) {
      checkpointInterruptedStage({ ...interrupted, message: `[wip] ${stageDef.stage} (stopped: error)`, reason: 'error' });
      emit({
        type: 'stage-completed',
        runId,
        stage: stageDef.stage,
        agent: agent.name,
        status: 'failed',
        completedAt: new Date().toISOString(),
      });
      return failRun(
        runId,
        emit,
        result.timedOut
          ? `${stageKo(stageDef.stage)} 차례가 ${result.errorDetail} 다시 시도하면 그 차례부터 이어서 해요.`
          : `${stageKo(stageDef.stage)} 차례에서 오류가 나서 멈췄어요 · ${result.errorDetail ?? '원인 불명'}`,
      );
    }

    // Clean success: make the official stage-completion checkpoint.
    // In the owner's own words: a follow-up's prompt opens with the earlier
    // context ("## 이어서 하는 작업입니다…"), and these commits land in the owner's
    // history when the result is brought into their folder (M59-E).
    const { committed, disabled } = stageCheckpoint(
      runId,
      workspacePath,
      stageDef.stage,
      stageCommitMessage(stageDef.stage, params.request?.trim() || task),
    );
    const afterSha = gitHeadSha(workspacePath);
    // From where this stage began — its first attempt, when it was resumed — so
    // a [wip] commit an interruption left is part of the stage's change.
    const { filesChanged, patch } =
      afterSha !== baseSha ? gitDiff(workspacePath, baseSha, afterSha) : { filesChanged: [] as string[], patch: '' };
    headSha = afterSha;

    const softNote = softStop ? '\n\n(턴 제한에 도달해 여기까지 진행했어요)' : '';
    const repoNote = disabled.length
      ? `\n\n(작업 중에 폴더 안에 새 git 저장소가 생겨서 치워 뒀어요: ${disabled.join(', ')} — 지우지 않고 서버 데이터 폴더의 quarantine에 보관해요)`
      : '';
    // The closing report, not the narration in front of it: "먼저 파일을
    // 읽겠습니다…" used to fill the whole summary, so the next stage was told
    // what the engineer *started* doing and never what they did.
    const report = result.report || result.text;
    // M62: a cut report still says its verdict and any 막힘 line.
    const cut = (max: number) =>
      keepVerdictLines(report, truncate(report, max), stageDef.produces === 'security-review');
    const payload: unknown =
      CODE_ARTIFACTS.has(stageDef.produces)
        ? ({
            summary: (report ? cut(CODE_REPORT_MAX_CHARS) : `파일 ${filesChanged.length}개를 고쳤어요`) + softNote + repoNote,
            baseSha,
            commitSha: afterSha,
            filesChanged,
            patch,
            ...(softStop ? { turnLimit: true } : {}),
          } satisfies DiffPayload & { turnLimit?: boolean })
        : {
            // Read-only stages (pm/designer/techlead) can't write files, so
            // their TEXT is the whole deliverable — store it at the per-type
            // cap, not the terse default (see context.summaryCapFor).
            summary:
              (VERDICT_ARTIFACTS.has(stageDef.produces)
                ? cut(summaryCapFor(stageDef.produces))
                : truncate(report, summaryCapFor(stageDef.produces))) +
              (filesChanged.length > 0 ? `\n\n(Workspace files touched: ${filesChanged.join(', ')})` : '') +
              softNote +
              repoNote,
            // Which commit this stage left behind, for the stage list (M55-⑦).
            ...(committed ? { commitSha: afterSha } : {}),
          };

    const artifactId = randomUUID();
    const artifact = insertArtifact({
      id: artifactId,
      runId,
      type: stageDef.produces,
      producedBy: agent.name,
      parentIds: parentEntries.map((p) => p.id),
      payload,
    });

    artifactsByType.set(stageDef.produces, { id: artifactId, producedBy: agent.name, payload });
    noteProduced(stageDef.produces);
    // What this session's spend bought (M60) — see setLedgerArtifactId.
    setLedgerArtifactId(ledgerEntry.id, artifactId);

    emit({
      type: 'artifact-created',
      runId,
      artifactId,
      artifactType: artifact.type,
      producedBy: artifact.producedBy,
      createdAt: artifact.createdAt,
    });

    emit({
      type: 'stage-completed',
      runId,
      stage: stageDef.stage,
      agent: agent.name,
      status: 'completed',
      completedAt: new Date().toISOString(),
    });

    // File whatever the CEO (or any stage) flagged for later.
    //
    // Harvested from the agent's FULL report, not the stored summary. The
    // summary is capped (see summaryCapFor), and a "- [교훈] ..." line sitting
    // near that cap came through chopped — which stored a truncated twin of a
    // lesson already recorded in full, since the two texts no longer matched.
    // Observed live: the same lesson saved twice, once ending in "원본 `se…".
    const reportText = result.text || ((payload as { summary?: string }).summary ?? '');
    const filed = collectBacklogItems(reportText, stageDef.stage, runId, projectPath);
    if (filed > 0) {
      console.log(`[pipeline] "${stageDef.stage}"가 개선 항목 ${filed}건을 백로그에 등록`);
    }

    // Harvest reusable lessons (self-growth): any agent may leave
    // "- [교훈] ..." lines when a run teaches something, and later runs get the
    // relevant ones injected into the agent they apply to. A lesson the team
    // re-learns is reinforced rather than discarded, so what keeps biting rises
    // to the top of what gets injected. See owner/lessons.ts.
    const { added, reinforced } = addLessons(
      extractLessons(reportText, stageDef.stage),
      projectPath,
    );
    if (added > 0 || reinforced > 0) {
      console.log(
        `[pipeline] "${stageDef.stage}" 교훈: 새로 ${added}건` +
          (reinforced > 0 ? `, 다시 확인된 것 ${reinforced}건 (반복되는 문제)` : ''),
      );
    }

    maybeScheduleRework(stages, artifactsByType, stageDef, payload, reworkLoop());

    if (planNote) consumePlanNote(runId);
    if (resumeNotes.length > 0) consumeResumeNotes(runId, stageDef.stage, stageDef.produces);

    // 계획 먼저 (M55-④): the planner just finished and there is more to do — stop
    // here and let the owner read the spec before any code is written. The run
    // is left exactly as a rate-limit pause leaves it (artifacts and commits in
    // place), so approving is just the ordinary resume.
    if (params.holdAfterPlan && stageDef.produces === 'plan' && stageIndex < stages.length - 1) {
      updateRunCurrentStage(runId, stages[stageIndex + 1].stage);
      updateRunStatus(runId, 'paused');
      updateRunLastPauseReason(runId, PLAN_PAUSE_REASON);
      emit({ type: 'run-halted', runId, reason: PLAN_PAUSE_REASON, haltedAt: new Date().toISOString() });
      return { runId, status: 'paused', reason: PLAN_PAUSE_REASON, hold: 'plan-approval' };
    }
  }

  updateRunCurrentStage(runId, null);
  // A clean finish means whatever pause/failure reason was recorded earlier
  // (this same run may have paused and resumed several times) no longer
  // describes the run's current state.
  updateRunLastPauseReason(runId, null);

  // M59: tests that passed before the team started and fail now. The one fix
  // pass already had its turn (see testGateCheckpoint), so this is final: the
  // task is not done, whatever the review said.
  const gateFinal = gateOn ? gateState(runId) : null;
  const typesFinal = gateOn ? typecheckState(runId) : undefined;
  const testsFailed = gateFinal?.verdict === 'regressed' || typesFinal?.verdict === 'regressed';

  // M62: may this be called done? Everything the server knows about the result,
  // written down for the owner (no record for work that writes no code).
  const judged = judge();
  if (judged) saveVerification(judged.record, judged.retry);
  const finalReview =
    (artifactsByType.get('review')?.payload as { summary?: string } | undefined)?.summary ?? '';
  const reviewRejected = Boolean(finalReview) && verdictNeedsRework(finalReview);
  const needsReview = judged ? judged.record.level === 'needs-review' : reviewRejected;

  // Publish the result as a branch + PR — never straight to the default
  // branch, only when the tech lead actually approved, and (M62) only when
  // nothing needs the owner. A failure here must not fail the run: the work is
  // already committed locally, and pushing is a convenience on top.
  if (needsReview) {
    console.log('[pipeline] 확인이 필요한 결과라 PR을 만들지 않았어요');
  } else {
    try {
      await publishIfApproved({ runId, task, workspacePath, artifactsByType });
    } catch (err) {
      console.error(`[pipeline] PR 생성 실패 (작업 결과는 로컬에 그대로 있어요): ${errorMessage(err)}`);
      // M62: an unattended run has nobody reading the log — say on the task why
      // its PR is missing. Saved before run-completed, so the page picks it up.
      if (err instanceof PublishBlockedError && judged) {
        const key = err instanceof SecretBlockedError ? 'secrets' : 'integrity';
        judged.record.items.push({ key, status: 'warn', text: err.message });
        saveVerification(judged.record, judged.retry);
      }
    }
  }

  updateRunStatus(runId, 'completed');
  emit({ type: 'run-completed', runId, status: 'completed', completedAt: new Date().toISOString() });

  // Every stage ran — but "ran" and "passed" are different answers, and the
  // queue used to give only the first one. See RunPipelineResult.verdict.
  const verdict: RunPipelineResult['verdict'] = needsReview ? 'rejected' : 'approved';
  if (needsReview) {
    // The complaint, not the review (see shared/text.verdictGist).
    updateRunLastPauseReason(
      runId,
      judged?.reason || `팀장이 수정을 요구했어요 — ${verdictGist(finalReview) || truncate(finalReview, 180)}`,
    );
  }

  // M56 ⑥: the "after" screenshot (approved or not). Bounded and never fails the run.
  await maybeCaptureRunScreen({ runId, kind: 'after', cwd: workspacePath, settings: getWorkspaceSettings(projectPath) });

  return {
    runId,
    status: 'completed',
    verdict,
    ...(testsFailed ? { testsFailed: true } : {}),
    ...(judged ? { level: judged.record.level } : {}),
    ...(judged?.notice ? { notice: judged.notice } : {}),
  };
}

/**
 * Stages shown the run's whole change (base..HEAD) instead of only their
 * parents' summaries — everyone who judges the work (M59).
 */
const REVIEWS_RUN_CHANGES: ReadonlySet<ArtifactType> = new Set<ArtifactType>([
  'test-result',
  'security-review',
  'review',
  'direction',
]);

/** Stops the run as cancelled between stages (the M59 test gate's own cancel point). */
function cancelBetweenStages(runId: string, emit: (event: WsEvent) => void, reason: string): RunPipelineResult {
  updateRunStatus(runId, 'cancelled');
  updateRunLastPauseReason(runId, reason);
  emit({ type: 'run-completed', runId, status: 'cancelled', completedAt: new Date().toISOString() });
  return { runId, status: 'cancelled', reason };
}

function failRun(runId: string, emit: (event: WsEvent) => void, reason: string): RunPipelineResult {
  // run-completed has no dedicated reason field (only run-halted does); log
  // it here so it isn't silently dropped until proper request logging exists.
  console.error(`[pipeline] run ${runId} failed: ${reason}`);
  updateRunStatus(runId, 'failed');
  updateRunLastPauseReason(runId, reason);
  emit({ type: 'run-completed', runId, status: 'failed', completedAt: new Date().toISOString() });
  return { runId, status: 'failed' };
}
