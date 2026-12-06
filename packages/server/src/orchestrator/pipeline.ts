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
  type WsEvent,
} from '@aiteam/shared';
import { loadAgentDefinition } from '../agents/loader.js';
import { config, getGithubToken } from '../config.js';
import { insertArtifact, listArtifactsByRun } from '../db/artifacts.js';
import { insertBacklogItem } from '../db/backlog.js';
import { getQuotaState } from '../db/quota.js';
import {
  getRun,
  insertRun,
  updateRunCurrentStage,
  updateRunLastPauseReason,
  updateRunPr,
  updateRunStatus,
} from '../db/runs.js';
import { runAgentStage } from '../engine/claude-agent.js';
import { buildAgentInput, summaryCapFor, truncate, type ParentArtifactRef } from './context.js';
import {
  ensureGitWorkspace,
  gitCheckpoint,
  gitDiff,
  gitHeadSha,
} from './workspace-git.js';
import { buildDifficultyPreset, type MissionPreset, type StageDefinition } from '../presets/feature-dev.js';
import { assessWorkload, enforceModelPolicy, resolveModel } from '../router/index.js';
import { renderPrinciplesForPrompt } from '../owner/profile.js';
import { addLessons, extractLessons, renderLessonsForPrompt } from '../owner/lessons.js';
import { renderTrendsForPrompt } from '../owner/trends.js';
import {
  branchNameFor,
  createPullRequest,
  getDefaultBranch,
  githubEnabled,
  parseOrigin,
  pushBranch,
} from '../git/github.js';
import { recordUsage } from '../wallet/index.js';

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
  preset: MissionPreset;
  /** Absolute path to an existing git repository the agents will actually read/write in. */
  workspacePath: string;
  /** Called for every pipeline event; wired to the WS broadcast in M4. No-op if omitted. */
  onEvent?: (event: WsEvent) => void;
  /** Coding agent for every stage of this run (M51). Claude by default. */
  engine?: TaskEngine;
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
   * Whether the tech lead actually signed the work off, set only when the
   * pipeline ran to the end (M17). 'rejected' means every stage completed but
   * the verdict still asks for changes after the one automatic fix pass — the
   * scheduler turns that into a 'needs-review' task rather than 'completed',
   * so a night of work can't report eight successes when three were rejected.
   */
  verdict?: 'approved' | 'rejected';
}

/**
 * How much of an engineer's closing report a code artifact keeps. The chat
 * shows it in full; the next stage gets the shorter per-type cap from
 * context.summaryCapFor.
 */
const CODE_REPORT_MAX_CHARS = 4000;

/** Diffs at or below this many changed lines skip the review session entirely (see the quota-saver block in runPipeline). */
const SMALL_DIFF_AUTO_APPROVE_LINES = 25;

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

/** Types whose payload is a git diff — 'ui-diff' is the frontend's own code artifact. */
const CODE_ARTIFACTS: ReadonlySet<ArtifactType> = new Set<ArtifactType>(['diff', 'ui-diff', 'rework']);

/**
 * Detects a tech-lead verdict that asks for changes. A run used to just STOP
 * at "조건부 승인 — fix this bug then merge", leaving the named bug sitting in
 * the workspace for a human to notice; unattended, nobody ever did. One
 * automatic fix pass closes that loop. Deliberately capped at one — a
 * review/fix ping-pong overnight is exactly how a quota disappears.
 */
function verdictNeedsRework(reviewText: string): boolean {
  const head = reviewText.slice(0, 600);
  return /반려/.test(head) || /조건부\s*승인/.test(head);
}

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
  const { runId, task, preset, workspacePath } = params;
  const engine: TaskEngine = params.engine ?? DEFAULT_TASK_ENGINE;
  const emit: (event: WsEvent) => void = params.onEvent ?? (() => {});

  const run = getRun(runId);
  if (!run) {
    throw new Error(
      `runPipeline: no run row found for id "${runId}" — call createRun() first (see http/routes.ts)`,
    );
  }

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

  // The user's own uncommitted work must never be swallowed into an agent's
  // stage commit (`git add -A` per stage sweeps everything). Fence it off in
  // its own baseline commit first, so agent commits contain only agent
  // changes and the user's work is trivially identifiable afterwards. On
  // resume this is a no-op (the [wip]/stage checkpoints left nothing dirty).
  try {
    const baseline = gitCheckpoint(workspacePath, '[aiteam] baseline — 실행 전 기존 변경 보존');
    if (baseline.committed) headSha = gitHeadSha(workspacePath);
  } catch (err) {
    return failRun(runId, emit, `작업 전에 폴더에 있던 변경을 따로 저장하지 못했어요 · ${errorMessage(err)}`);
  }

  const difficultyPreset = buildDifficultyPreset(preset);

  // Artifacts produced so far, keyed by type — this linear pipeline produces
  // at most one artifact per type, so a map is sufficient for parent lookup.
  const artifactsByType = new Map<ArtifactType, { id: string; producedBy: string; payload: unknown }>();

  // M8 resume: a run paused mid-pipeline already has artifacts (and git
  // commits) for the stages it finished before the rate limit hit. Reload
  // them so this (re-)invocation skips those stages and continues from the
  // first one that hasn't produced its artifact yet.
  for (const existing of listArtifactsByRun(runId)) {
    artifactsByType.set(existing.type, {
      id: existing.id,
      producedBy: existing.producedBy,
      payload: existing.payload,
    });
  }

  // Mutable: a rejected review appends one fix stage (see maybeScheduleRework).
  const stages: StageDefinition[] = [...preset.stages];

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
  function maybeScheduleRework(stageDef: StageDefinition, payload: unknown): void {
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

    console.log(
      `[pipeline] 리뷰가 수정을 요구 — "${codeStage.stage}"에게 재작업 1회 배정 후 재검토`,
    );
  }

  for (let stageIndex = 0; stageIndex < stages.length; stageIndex++) {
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
      maybeScheduleRework(stageDef, artifactsByType.get(stageDef.produces)?.payload);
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

    // 작업양에 맞는 자동 선택: implementation stages (the ones that write
    // code) get Opus when the task is architecture-sized, Sonnet otherwise.
    // Verification/planning stages always stay on Sonnet — reviewing heavy
    // work is much cheaper than producing it.
    let chosenTier = resolved.tier;
    if (CODE_ARTIFACTS.has(stageDef.produces)) {
      const spec = artifactsByType.get('plan');
      const specChars = ((spec?.payload as { summary?: string } | null)?.summary ?? '').length;
      if (assessWorkload(task, specChars) === 'heavy') chosenTier = 'opus';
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

    // Quota saver: verification stages (QA, tech-lead review) each cost a
    // full agentic session (system prompt + tool schemas + exploration
    // turns) even when the diff they would examine is a handful of lines —
    // more tokens spent checking than were spent writing. Below the
    // threshold, auto-approve and skip the session entirely; the git
    // checkpoint still allows a human look in the morning.
    if (
      stageDef.produces === 'review' ||
      stageDef.produces === 'test-result' ||
      stageDef.produces === 'security-review'
    ) {
      const codeParents = parentEntries.filter((p) => CODE_ARTIFACTS.has(p.type));
      const changedLines = codeParents
        .map((p) => ((p.payload as DiffPayload).patch ?? '') as string)
        .join('\n')
        .split('\n')
        .filter((l) => /^\+(?!\+\+)|^-(?!--)/.test(l)).length;
      const smallDiff = codeParents.length > 0 && changedLines > 0 && changedLines <= SMALL_DIFF_AUTO_APPROVE_LINES;
      // No code changed at all — the engineer found the work already done, or
      // decided nothing was needed. A security review of an empty diff has
      // nothing to attack: one real run spent ~163k tokens on exactly that.
      // QA and the tech lead still run, because "it was already done" is a
      // claim someone should check — and in that run the lead did, by reading
      // the git history.
      const emptyDiffSecurity =
        stageDef.produces === 'security-review' && codeParents.length > 0 && changedLines === 0;
      if (smallDiff || emptyDiffSecurity) {
        const artifactId = randomUUID();
        const skipped =
          stageDef.produces === 'review'
            ? '리뷰'
            : stageDef.produces === 'security-review'
              ? '보안 점검'
              : 'QA';
        const payload = {
          summary: emptyDiffSecurity
            ? `자동 통과: 바뀐 코드가 없어 ${skipped} 세션을 생략했어요 (토큰 절약).`
            : `자동 승인: 변경이 ${changedLines}줄로 작아 ${skipped} 세션을 생략했어요 (토큰 절약). git 커밋에서 직접 확인 가능.`,
        };
        const artifact = insertArtifact({
          id: artifactId,
          runId,
          type: stageDef.produces,
          producedBy: agent.name,
          parentIds: parentEntries.map((p) => p.id),
          payload,
        });
        artifactsByType.set(stageDef.produces, { id: artifactId, producedBy: agent.name, payload });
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
    const lessons = renderLessonsForPrompt(stageDef.stage, workspacePath);
    if (lessons) stageSystemPrompt = `${stageSystemPrompt}\n\n${lessons}`;
    // ...and what this teammate concluded about their own field while idle
    // (M16). Separate from lessons: those are earned on this repo, these are
    // craft-level and already carry a stance. See owner/trends.ts.
    const trends = renderTrendsForPrompt(stageDef.stage);
    if (trends) stageSystemPrompt = `${stageSystemPrompt}\n\n${trends}`;

    const { systemPrompt, promptText } = buildAgentInput({
      systemPrompt: stageSystemPrompt,
      task,
      parentArtifacts,
    });

    const baseSha = headSha;

    const result = await runAgentStage({
      stage: stageDef.stage,
      systemPrompt,
      promptText,
      modelId,
      cwd: workspacePath,
      maxTurns: stageDef.maxTurns,
      permissionMode: stageDef.permissionMode,
      runId,
      engine,
      tier: tier === 'opus' ? 'opus' : 'sonnet',
    });

    recordUsage({
      runId,
      engine,
      agent: agent.name,
      modelTier: tier,
      modelId,
      usage: result.usage,
      totalCostUsd: result.totalCostUsd,
    });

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
      gitCheckpoint(workspacePath, `[wip] ${stageDef.stage} (stopped: over budget)`);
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
      gitCheckpoint(workspacePath, `[wip] ${stageDef.stage} (cancelled)`);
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
      gitCheckpoint(workspacePath, `[wip] ${stageDef.stage} (stopped: auth error)`);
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
    if (result.rateLimit && result.rateLimit.status !== 'allowed') {
      gitCheckpoint(workspacePath, `[wip] ${stageDef.stage} (paused: rate limited)`);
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
      gitCheckpoint(workspacePath, `[wip] ${stageDef.stage} (paused: connection lost)`);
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
      gitCheckpoint(workspacePath, `[wip] ${stageDef.stage} (stopped: error)`);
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
    const { committed } = gitCheckpoint(workspacePath, `[${stageDef.stage}] ${task}`);
    const afterSha = gitHeadSha(workspacePath);
    const { filesChanged, patch } = committed ? gitDiff(workspacePath, baseSha, afterSha) : { filesChanged: [] as string[], patch: '' };
    headSha = afterSha;

    const softNote = softStop ? '\n\n(턴 제한에 도달해 여기까지 진행했어요)' : '';
    // The closing report, not the narration in front of it: "먼저 파일을
    // 읽겠습니다…" used to fill the whole summary, so the next stage was told
    // what the engineer *started* doing and never what they did.
    const report = result.report || result.text;
    const payload: unknown =
      CODE_ARTIFACTS.has(stageDef.produces)
        ? ({
            summary:
              (report ? truncate(report, CODE_REPORT_MAX_CHARS) : `파일 ${filesChanged.length}개를 고쳤어요`) +
              softNote,
            baseSha,
            commitSha: afterSha,
            filesChanged,
            patch,
          } satisfies DiffPayload)
        : {
            // Read-only stages (pm/designer/techlead) can't write files, so
            // their TEXT is the whole deliverable — store it at the per-type
            // cap, not the terse default (see context.summaryCapFor).
            summary:
              truncate(report, summaryCapFor(stageDef.produces)) +
              (filesChanged.length > 0 ? `\n\n(Workspace files touched: ${filesChanged.join(', ')})` : '') +
              softNote,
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
    const filed = collectBacklogItems(reportText, stageDef.stage, runId, workspacePath);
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
      workspacePath,
    );
    if (added > 0 || reinforced > 0) {
      console.log(
        `[pipeline] "${stageDef.stage}" 교훈: 새로 ${added}건` +
          (reinforced > 0 ? `, 다시 확인된 것 ${reinforced}건 (반복되는 문제)` : ''),
      );
    }

    maybeScheduleRework(stageDef, payload);
  }

  updateRunCurrentStage(runId, null);
  // A clean finish means whatever pause/failure reason was recorded earlier
  // (this same run may have paused and resumed several times) no longer
  // describes the run's current state.
  updateRunLastPauseReason(runId, null);

  // Publish the result as a branch + PR — never straight to the default
  // branch, and only when the tech lead actually approved. A failure here must
  // not fail the run: the work is already committed locally, and pushing is a
  // convenience on top.
  try {
    await publishIfApproved({ runId, task, workspacePath, artifactsByType });
  } catch (err) {
    console.error(`[pipeline] PR 생성 실패 (작업 결과는 로컬에 그대로 있어요): ${errorMessage(err)}`);
  }

  updateRunStatus(runId, 'completed');
  emit({ type: 'run-completed', runId, status: 'completed', completedAt: new Date().toISOString() });

  // Every stage ran — but "ran" and "passed" are different answers, and the
  // queue used to give only the first one. The rework pass above gets one
  // attempt at a 반려/조건부 승인; if the verdict still asks for changes after
  // it, the work is finished but NOT approved, and saying "다 됐어요" would
  // hide exactly the tasks that need a human. See RunPipelineResult.verdict.
  const finalReview =
    (artifactsByType.get('review')?.payload as { summary?: string } | undefined)?.summary ?? '';
  const verdict: RunPipelineResult['verdict'] =
    finalReview && verdictNeedsRework(finalReview) ? 'rejected' : 'approved';
  if (verdict === 'rejected') {
    // The complaint, not the review: the whole thing used to be pasted in and
    // the actual problem sat past the cut-off (see shared/text.verdictGist).
    updateRunLastPauseReason(runId, `팀장이 수정을 요구했어요 — ${verdictGist(finalReview) || truncate(finalReview, 180)}`);
  }

  return { runId, status: 'completed', verdict };
}

/**
 * Pushes an `aiteam/...` branch and opens a PR, when:
 * - a GitHub token is configured,
 * - the workspace has a GitHub origin,
 * - the run produced code, and
 * - the tech lead's verdict was a plain 승인 (반려/조건부 승인 means the code
 *   is known to need changes — publishing that would just create noise).
 *
 * Merging is deliberately NOT done here. The owner merges with one click in
 * the UI; an unattended overnight run must not land code on the default
 * branch without a human ever seeing it.
 */
async function publishIfApproved(params: {
  runId: string;
  task: string;
  workspacePath: string;
  artifactsByType: Map<ArtifactType, { id: string; producedBy: string; payload: unknown }>;
}): Promise<void> {
  const { runId, task, workspacePath, artifactsByType } = params;
  if (!githubEnabled()) return;

  if (!runChangedFiles(artifactsByType)) {
    console.log('[pipeline] 바뀐 파일이 없어 PR을 만들지 않았어요');
    return;
  }

  const reviewText = (artifactsByType.get('review')?.payload as { summary?: string } | undefined)?.summary ?? '';
  const approved = /승인/.test(reviewText) && !verdictNeedsRework(reviewText);
  if (!approved) {
    console.log('[pipeline] 테크리드 승인이 아니라 PR을 만들지 않았어요');
    return;
  }

  await publishRun({ runId, task, workspacePath, reviewText });
}

/**
 * Whether any code stage of this run actually changed a file.
 *
 * Having a code artifact is not enough: an engineer who finds the work already
 * done still produces one, with no files in it. Publishing that pushed the
 * folder's existing tip as a "new" PR — a duplicate of whatever earlier PR was
 * still open (one real case opened PR #4 identical to the unmerged #3).
 */
export function runChangedFiles(artifactsByType: Map<ArtifactType, { payload: unknown }>): boolean {
  return [...CODE_ARTIFACTS].some(
    (t) => ((artifactsByType.get(t)?.payload as DiffPayload | undefined)?.filesChanged?.length ?? 0) > 0,
  );
}

/**
 * Pushes a run's result to an `aiteam/...` branch and opens the PR. Returns
 * the PR url, or null when there is nowhere to publish (no token, no GitHub
 * origin). Throws on a push/API failure.
 *
 * Split out of publishIfApproved (M46) so a 봐주세요 task the owner accepts
 * as-is can be published too — the owner's "괜찮아요" is the approval there.
 *
 * `commit` pins what gets published: by the time the owner accepts, a later
 * task in the same folder may have committed on top, and pushing HEAD would
 * smuggle that work into this run's PR.
 */
export async function publishRun(params: {
  runId: string;
  task: string;
  workspacePath: string;
  reviewText: string;
  commit?: string;
  acceptedByOwner?: boolean;
}): Promise<string | null> {
  const { runId, task, workspacePath, reviewText, commit, acceptedByOwner } = params;
  const ref = parseOrigin(workspacePath);
  if (!ref) return null; // no GitHub remote — nothing to push to
  const token = getGithubToken();
  if (!token) return null;

  const title = task.split('\n')[0].slice(0, 60);
  const branch = branchNameFor(title, runId);
  pushBranch(workspacePath, ref, branch, token, commit);

  const base = await getDefaultBranch(ref, token);
  const body = [
    '이 PR은 AI 개발팀이 자동으로 만들었어요.',
    '',
    `**작업**: ${task.split('\n')[0]}`,
    '',
    ...(acceptedByOwner
      ? ['> 팀장은 수정을 요구했지만, 오너가 확인하고 이대로 받아들였어요.', '']
      : []),
    '### 테크리드 리뷰',
    truncate(reviewText, 1500),
    '',
    '---',
    '_머지는 사람이 확인 후 진행하세요._',
  ].join('\n');

  const pr = await createPullRequest(ref, token, { head: branch, base, title: `[AI팀] ${title}`, body });
  updateRunPr(runId, { number: pr.number, url: pr.url, branch });
  console.log(`[pipeline] PR 생성 완료: ${pr.url}`);
  return pr.url;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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
