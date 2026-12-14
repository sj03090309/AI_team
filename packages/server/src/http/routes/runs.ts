import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { LocalSyncOutcome, Task, WsEvent } from '@aiteam/shared';
import { config, getGithubToken } from '../../config.js';
import { listActivityByRun, ACTIVITY_MAX_PER_RUN } from '../../db/activity.js';
import { listArtifactsByRun } from '../../db/artifacts.js';
import { listLedgerByRun } from '../../db/ledger.js';
import { getVerification } from '../../db/verification.js';
import { findActiveRun, getRun, markRunPrMerged, updateRunStatus } from '../../db/runs.js';
import { getSteerNote, insertSteerNote, listSteerNotes } from '../../db/steer.js';
import { deliverSteerNow } from '../../engine/stage-input.js';
import { getTask, getTaskByRunId, getTaskWorkHead } from '../../db/tasks.js';
import { createRun, runPipeline } from '../../orchestrator/pipeline.js';
import { tidyWorktreeAfterMerge } from '../../orchestrator/worktree.js';
import { featureDevPreset } from '../../presets/feature-dev.js';
import { listPresets, resolvePreset } from '../../presets/index.js';
import {
  deleteBranch,
  getDefaultBranch,
  githubFetchUrl,
  isPullRequestMerged,
  mergePullRequest,
  parseOrigin,
  type RepoRef,
} from '../../git/github.js';
import { markLandedChain, pullAfterRemoteMerge } from '../../orchestrator/land-local.js';
import { broadcast } from '../../ws/hub.js';

const createRunBodySchema = z.object({
  task: z.string().min(1, 'task is required'),
  preset: z.string().optional(),
  tokenBudget: z.number().positive().optional(),
  // No costBudgetUsd: dollar-budget halting was removed in M6 (this runs on a
  // subscription, so there is no per-token charge to cap) and the column only
  // survives because it is NOT NULL — see orchestrator/pipeline.createRun.
  // Accepting the field here advertised a knob that silently did nothing.
});

/** A note must say something, and not run on — it ends up in an agent's prompt. */
const STEER_TEXT_MAX_CHARS = 2000;
const steerBodySchema = z.object({ text: z.string().trim().min(1).max(STEER_TEXT_MAX_CHARS) });

/** Runs that are over — nothing is left to hand a note to. */
const FINISHED_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled']);

const ACTIVITY_DEFAULT_LIMIT = 200;

export function registerRunRoutes(app: FastifyInstance): void {
  app.get('/api/presets', async () => {
    return {
      presets: listPresets().map((preset) => ({
        name: preset.name,
        stages: preset.stages.map((stage) => ({
          stage: stage.stage,
          consumes: stage.consumes,
          produces: stage.produces,
        })),
      })),
    };
  });

  app.post('/api/runs', async (request, reply) => {
    const parsed = createRunBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid request body', issues: parsed.error.issues });
    }

    const { task, tokenBudget } = parsed.data;
    const presetName = parsed.data.preset ?? featureDevPreset.name;
    const preset = resolvePreset(presetName);
    if (!preset) {
      return reply.code(400).send({ error: `Unknown preset "${presetName}"` });
    }

    const activeRun = findActiveRun();
    if (activeRun) {
      return reply.code(409).send({
        error: 'A run is already in progress',
        runId: activeRun.id,
        status: activeRun.status,
      });
    }

    // Create the run row synchronously (better-sqlite3 has no async gap) so
    // we can return its id immediately, then start the pipeline in the
    // background — do NOT await it here.
    const run = createRun({ task, preset, tokenBudget });

    // This direct-trigger path still targets the single configured
    // workspace (config.workspacePath) — task-queue runs (POST /api/tasks)
    // instead pin their own workspace_path per task, see scheduler/index.ts.
    void runPipeline({
      runId: run.id,
      task,
      preset,
      workspacePath: config.workspacePath,
      onEvent: broadcast,
    }).catch((err: unknown) => {
      // Safety net: runPipeline already handles expected failures internally
      // (parse failure, budget halt) by updating run status and emitting an
      // event. This only fires on a genuinely unexpected throw, so the
      // server never crashes and the run never gets stuck in 'running'.
      app.log.error(err, `runPipeline threw unexpectedly for run ${run.id}`);
      updateRunStatus(run.id, 'failed');
      const event: WsEvent = {
        type: 'run-completed',
        runId: run.id,
        status: 'failed',
        completedAt: new Date().toISOString(),
      };
      broadcast(event);
    });

    return reply.code(201).send({ runId: run.id });
  });

  app.get('/api/runs/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const run = getRun(id);
    if (!run) {
      return reply.code(404).send({ error: `Run "${id}" not found` });
    }
    return run;
  });

  /** M62: what was checked before the run was called done; null when there is no record. */
  app.get('/api/runs/:id/verification', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getRun(id)) return reply.code(404).send({ error: `Run "${id}" not found` });
    return { verification: getVerification(id) };
  });

  app.get('/api/runs/:id/artifacts', async (request) => {
    const { id } = request.params as { id: string };
    return { artifacts: listArtifactsByRun(id) };
  });

  /** M55 ③: what the agents touched during this run, oldest first. */
  app.get('/api/runs/:id/activity', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getRun(id)) return reply.code(404).send({ error: `Run "${id}" not found` });
    const raw = Number((request.query as { limit?: string }).limit);
    const limit =
      Number.isFinite(raw) && raw >= 1 ? Math.min(Math.floor(raw), ACTIVITY_MAX_PER_RUN) : ACTIVITY_DEFAULT_LIMIT;
    return { entries: listActivityByRun(id, limit) };
  });

  /** M55 ③: the owner's notes on this run, and which stage got each. */
  app.get('/api/runs/:id/steer', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getRun(id)) return reply.code(404).send({ error: `Run "${id}" not found` });
    return { notes: listSteerNotes(id) };
  });

  /**
   * M55 ③: "끼어들기" — add an instruction while the run is going. M59: when a
   * Claude stage is running it goes straight into that stage's session (the
   * note comes back already consumed, `consumedLive`); otherwise it reaches the
   * next stage that starts (see engine/steer-prompt.ts). Passes the same
   * loopback/origin guards as every other route: they are global hooks
   * (index.ts), nothing to repeat here.
   */
  app.post('/api/runs/:id/steer', async (request, reply) => {
    const { id } = request.params as { id: string };
    const run = getRun(id);
    if (!run) return reply.code(404).send({ error: `Run "${id}" not found` });
    if (FINISHED_RUN_STATUSES.has(run.status)) {
      return reply.code(409).send({ error: '이미 끝난 작업이라 지시를 덧붙일 수 없어요' });
    }
    const parsed = steerBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: `지시는 1자 이상 ${STEER_TEXT_MAX_CHARS}자 이하로 적어주세요` });
    }
    const note = insertSteerNote(id, parsed.data.text);
    if (deliverSteerNow(id) > 0) return reply.code(201).send(getSteerNote(note.id) ?? note);
    return reply.code(201).send(note);
  });

  app.get('/api/runs/:id/ledger', async (request) => {
    const { id } = request.params as { id: string };
    return { ledger: listLedgerByRun(id) };
  });

  /**
   * One-click merge — "이제 올려줘".
   *
   * The pipeline only ever opens a PR; landing it on the default branch is an
   * explicit human action, and this is that action. Merges the PR the run
   * created, then (M59-E) brings the result into the owner's folder when that
   * can be done safely — `localSync` says what happened there.
   */
  app.post('/api/runs/:id/merge', async (request, reply) => {
    const { id } = request.params as { id: string };
    const run = getRun(id);
    if (!run) return reply.code(404).send({ error: `Run "${id}" not found` });
    if (!run.prNumber) return reply.code(400).send({ error: '이 작업에는 올릴 PR이 없어요' });
    // Already landed. Answering success without touching GitHub keeps a double
    // click (or a stale tab) from turning into a second merge attempt on a
    // closed PR, which GitHub answers with an error the owner cannot act on.
    if (run.prMergedAt) return { merged: true, alreadyMerged: true, prUrl: run.prUrl };

    const token = getGithubToken();
    if (!token) return reply.code(400).send({ error: 'GITHUB_TOKEN이 설정되지 않았어요' });

    // The PR belongs to the workspace of the task that owns this run.
    const task = getTaskByRunId(id);
    if (!task) return reply.code(404).send({ error: '이 실행의 작업을 찾을 수 없어요' });
    // The repository the PR was opened in, not whatever origin says today: a
    // changed origin must not point this at another project's same-numbered PR.
    const ref = repoOfPullRequest(run.prUrl) ?? parseOrigin(task.workspacePath);
    if (!ref) return reply.code(400).send({ error: 'GitHub 원격(origin)이 없어요' });

    // GitHub may already have it — either from a merge this app made before it
    // recorded them (M34), or from a merge done by hand in the browser. Either
    // way, attempting it again only produces an error the owner can't act on.
    if ((await isPullRequestMerged(ref, token, run.prNumber)) === true) {
      markRunPrMerged(id);
      // Tidy its branch here too (M49). A PR whose commits landed through
      // another PR is marked merged by GitHub itself, and this path used to
      // return before the cleanup below — so those aiteam/... branches stayed
      // on the remote forever.
      if (run.prBranch) await deleteBranch(ref, token, run.prBranch);
      const localSync = await afterRemoteMerge(task, ref, token);
      return { merged: true, alreadyMerged: true, prUrl: run.prUrl, localSync };
    }

    try {
      await mergePullRequest(ref, token, run.prNumber, `[AI팀] ${run.task.split('\n')[0].slice(0, 60)}`);
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
    }

    // Write it down before anything else can fail. Until M34 this route
    // recorded nothing at all, so the merge existed only on GitHub: refresh
    // the page and "이대로 반영하기" was back, asking the owner to do a thing
    // they had just done.
    markRunPrMerged(id);

    // Tidy up the branch this run pushed, now that its commits are on the
    // default branch. Best-effort inside deleteBranch() — the merge already
    // succeeded, so housekeeping must not turn it into an error response.
    if (run.prBranch) await deleteBranch(ref, token, run.prBranch);
    const localSync = await afterRemoteMerge(task, ref, token);

    return { merged: true, prUrl: run.prUrl, localSync };
  });
}

function repoOfPullRequest(prUrl: string | null | undefined): RepoRef | null {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/.exec(prUrl ?? '');
  return m ? { owner: m[1]!, repo: m[2]! } : null;
}

/**
 * After a PR is on GitHub's default branch (M59-E): earlier tasks of the same
 * separate-workspace chain came in with it (the PR was cut from the chain's
 * branch), worktrees that did their job are tidied, and the owner's own folder
 * gets the merge too — `git pull --ff-only` when it is clean and on that
 * branch; otherwise only a sentence saying why not. Never throws: the merge
 * already happened.
 */
async function afterRemoteMerge(task: Task, ref: RepoRef, token: string): Promise<LocalSyncOutcome> {
  const landed = [task.id];
  const head = task.workBranch ? getTaskWorkHead(task.id) : null;
  if (head) {
    try {
      landed.push(...markLandedChain(task, head, task.workspacePath));
    } catch (err) {
      console.warn(`[merge] 앞 작업들을 반영됨으로 적지 못했어요: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const id of new Set(landed)) {
    const t = getTask(id);
    if (t) tidyWorktreeAfterMerge(t);
  }

  let base: string;
  try {
    base = await getDefaultBranch(ref, token);
  } catch {
    return { pulled: false, message: '기본 가지 이름을 GitHub에서 읽지 못해서 내 폴더로는 가져오지 않았어요. 나중에 git pull 하면 들어와요.' };
  }
  return pullAfterRemoteMerge({ folder: task.workspacePath, branch: base, url: githubFetchUrl(ref, token), secret: token });
}
