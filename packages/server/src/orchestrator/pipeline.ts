import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { ArtifactType, DiffPayload, Run, RunStatus, WsEvent } from '@aiteam/shared';
import { loadAgentDefinition } from '../agents/loader.js';
import { config } from '../config.js';
import { insertArtifact, listArtifactsByRun } from '../db/artifacts.js';
import { getRun, insertRun, updateRunCurrentStage, updateRunStatus } from '../db/runs.js';
import { runAgentStage } from '../engine/claude-agent.js';
import { buildAgentInput, summaryCapFor, truncate, type ParentArtifactRef } from './context.js';
import { buildDifficultyPreset, type MissionPreset } from '../presets/feature-dev.js';
import { assessWorkload, enforceModelPolicy, resolveModel } from '../router/index.js';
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
}

const GIT_COMMIT_AUTHOR = ['-c', 'user.name=AITeam Bot', '-c', 'user.email=aiteam-bot@localhost'];

/** Diffs at or below this many changed lines skip the review session entirely (see the quota-saver block in runPipeline). */
const SMALL_DIFF_AUTO_APPROVE_LINES = 25;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function gitHeadSha(cwd: string): string {
  return git(cwd, ['rev-parse', 'HEAD']);
}

function gitHasChanges(cwd: string): boolean {
  return git(cwd, ['status', '--porcelain']).length > 0;
}

/**
 * Validates the workspace is usable as a git checkpoint target and returns
 * its current HEAD sha. A freshly `git init`'d repo has no commits yet (HEAD
 * doesn't resolve) — in that case an empty root commit is created so every
 * stage always has a valid baseSha to diff against. Throws if `cwd` isn't a
 * git repository at all.
 */
function ensureGitWorkspace(cwd: string): string {
  try {
    return gitHeadSha(cwd);
  } catch {
    git(cwd, [...GIT_COMMIT_AUTHOR, 'commit', '--allow-empty', '-m', '[init] empty root commit']);
    return gitHeadSha(cwd);
  }
}

/** Stages and commits all current changes, if any. No-op (no commit) when the workspace is already clean. */
function gitCheckpoint(cwd: string, message: string): { committed: boolean } {
  if (!gitHasChanges(cwd)) return { committed: false };
  git(cwd, ['add', '-A']);
  git(cwd, [...GIT_COMMIT_AUTHOR, 'commit', '-m', message]);
  return { committed: true };
}

function gitDiff(cwd: string, baseSha: string, headSha: string): { filesChanged: string[]; patch: string } {
  if (baseSha === headSha) return { filesChanged: [], patch: '' };
  const filesChanged = git(cwd, ['diff', '--name-only', `${baseSha}..${headSha}`])
    .split('\n')
    .filter(Boolean);
  const patch = git(cwd, ['diff', `${baseSha}..${headSha}`]);
  return { filesChanged, patch };
}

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
  });

  let headSha: string;
  try {
    headSha = ensureGitWorkspace(workspacePath);
  } catch (err) {
    return failRun(
      runId,
      emit,
      `Workspace "${workspacePath}" is not usable as a git repository: ${errorMessage(err)}`,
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
    return failRun(runId, emit, `Could not preserve pre-existing changes: ${errorMessage(err)}`);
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

  for (const stageDef of preset.stages) {
    const agent = loadAgentDefinition(stageDef.stage);
    if (!agent) {
      return failRun(runId, emit, `No agent definition found for stage "${stageDef.stage}"`);
    }

    // Already completed in a prior (pre-pause) invocation — skip without
    // spending any tokens. Its artifact is already in artifactsByType (loaded
    // above) so downstream stages can still consume it as a parent.
    if (artifactsByType.has(stageDef.produces)) {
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
    if (stageDef.produces === 'diff') {
      const spec = artifactsByType.get('plan');
      const specChars = ((spec?.payload as { summary?: string } | null)?.summary ?? '').length;
      if (assessWorkload(task, specChars) === 'heavy') chosenTier = 'opus';
    }

    // Hard policy: never Fable, never haiku — Sonnet floor, Opus ceiling.
    const { tier, modelId } = enforceModelPolicy(chosenTier, config.models);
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
    if (stageDef.produces === 'review' || stageDef.produces === 'test-result') {
      const diffParent = parentEntries.find((p) => p.type === 'diff');
      const patch = diffParent ? (((diffParent.payload as DiffPayload).patch ?? '') as string) : '';
      const changedLines = patch
        .split('\n')
        .filter((l) => /^\+(?!\+\+)|^-(?!--)/.test(l)).length;
      if (diffParent && changedLines > 0 && changedLines <= SMALL_DIFF_AUTO_APPROVE_LINES) {
        const artifactId = randomUUID();
        const skipped = stageDef.produces === 'review' ? '리뷰' : 'QA';
        const payload = {
          summary: `자동 승인: 변경이 ${changedLines}줄로 작아 ${skipped} 세션을 생략했어요 (토큰 절약). git 커밋에서 직접 확인 가능.`,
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

    const { systemPrompt, promptText } = buildAgentInput({
      systemPrompt: agent.systemPrompt,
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
    });

    recordUsage({
      runId,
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
      const reason = `Stage "${stageDef.stage}" hit an authentication error (${result.errorDetail ?? 'no detail'}) — check CLAUDE_CODE_OAUTH_TOKEN`;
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
        reason: `Rate limited during stage "${stageDef.stage}" (${result.rateLimit.status})`,
        haltedAt: new Date().toISOString(),
        resetsAt,
      });
      // 'paused' is a real persisted RunStatus as of M7 (previously mapped to
      // 'halted' as a workaround before it existed) — see shared/src/run.ts.
      updateRunStatus(runId, 'paused');
      return {
        runId,
        status: 'paused',
        resetsAt,
        reason: `Rate limited during stage "${stageDef.stage}"`,
      };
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
      const reason = `Connection lost during stage "${stageDef.stage}" (${result.errorDetail ?? 'no detail'})`;
      emit({ type: 'run-halted', runId, reason, haltedAt: new Date().toISOString() });
      updateRunStatus(runId, 'paused');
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
        `Stage "${stageDef.stage}" failed (${result.errorDetail ?? 'unknown error'})`,
      );
    }

    // Clean success: make the official stage-completion checkpoint.
    const { committed } = gitCheckpoint(workspacePath, `[${stageDef.stage}] ${task}`);
    const afterSha = gitHeadSha(workspacePath);
    const { filesChanged, patch } = committed ? gitDiff(workspacePath, baseSha, afterSha) : { filesChanged: [] as string[], patch: '' };
    headSha = afterSha;

    const softNote = softStop ? '\n\n(턴 제한에 도달해 여기까지 진행했어요)' : '';
    const payload: unknown =
      stageDef.produces === 'diff'
        ? ({
            summary: (result.text ? truncate(result.text) : `${filesChanged.length} file(s) changed`) + softNote,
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
              truncate(result.text, summaryCapFor(stageDef.produces)) +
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
  }

  updateRunCurrentStage(runId, null);
  updateRunStatus(runId, 'completed');
  emit({ type: 'run-completed', runId, status: 'completed', completedAt: new Date().toISOString() });
  return { runId, status: 'completed' };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function failRun(runId: string, emit: (event: WsEvent) => void, reason: string): RunPipelineResult {
  // run-completed has no dedicated reason field (only run-halted does); log
  // it here so it isn't silently dropped until proper request logging exists.
  console.error(`[pipeline] run ${runId} failed: ${reason}`);
  updateRunStatus(runId, 'failed');
  emit({ type: 'run-completed', runId, status: 'failed', completedAt: new Date().toISOString() });
  return { runId, status: 'failed' };
}
