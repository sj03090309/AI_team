import { existsSync } from 'node:fs';
import {
  stageKo,
  type Artifact,
  type ArtifactType,
  type DiffPayload,
  type Run,
  type RollbackResult,
  type StageRecord,
  type StageStatus,
  type Task,
} from '@aiteam/shared';
import { deleteArtifactsByTypes, listArtifactsByRun } from '../db/artifacts.js';
import { deleteVerification } from '../db/verification.js';
import { getRun, updateRunLastPauseReason } from '../db/runs.js';
import {
  discardResumeNotes,
  discardRetryPasses,
  listRunCommits,
  listStageTimes,
  type RunCommit,
} from '../db/run-stages.js';
import { getTaskByRunId, getTaskWorktreePath, listTasksByWorkspace, setTaskWorkHead, updateTask } from '../db/tasks.js';
import { presetForTask } from '../presets/compose.js';
import { resolvePreset } from '../presets/index.js';
import {
  gitHasChanges,
  gitHeadSha,
  gitIsAncestorOfHead,
  gitRecentCommits,
  gitRevert,
  gitRevertedShas,
} from './workspace-git.js';

/**
 * M55-⑦: a run's stages as the owner sees them, and the rollback that goes with
 * them. Everything the rollback needs to be safe lives here in one place:
 * which commits belong to the run, which are still in effect, and what is
 * allowed right now.
 */

interface PlannedStage {
  stage: string;
  /** The artifact this stage hands on, when known (it decides whether the stage counts as done). */
  produces: ArtifactType | null;
}

interface StageCommit extends RunCommit {
  /** Position of the owning stage in the planned list, -1 if it is not in it. */
  index: number;
}

export interface RunStageInspection {
  run: Run;
  task: Task | undefined;
  records: StageRecord[];
  /** Commits still in effect in the workspace, in the order they were made. */
  liveCommits: StageCommit[];
  planned: PlannedStage[];
  /** Why a rollback is not possible right now, independent of which stage — null when it is. */
  blockedReason: string | null;
}

/** The stages this run goes through, in order — what the run-started event announces. */
function plannedStages(run: Run, task: Task | undefined, artifacts: Artifact[]): PlannedStage[] {
  // The scheduler's own planner, so the list on screen is the one that runs (M59).
  const preset = task ? presetForTask(task) : resolvePreset(run.preset);
  if (preset) return preset.stages.map((s) => ({ stage: s.stage, produces: s.produces }));

  // The task is gone and the preset was composed per task ('auto-…'): rebuild
  // the list from who actually produced something.
  const seen = new Map<string, ArtifactType>();
  for (const a of artifacts) if (!seen.has(a.producedBy)) seen.set(a.producedBy, a.type);
  return [...seen].map(([stage, produces]) => ({ stage, produces }));
}

const norm = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * Commits of a run made before M55 started writing them down: found by their
 * message (`[stage] task`, see stageCheckpoint) inside the run's own time
 * window, plus the shas the engineers' diff artifacts recorded. Interrupted
 * (`[wip]`) commits cannot be told apart from another run's, so they are left
 * out — an old run's rollback may therefore be incomplete, never wrong.
 */
function locateLegacyCommits(
  cwd: string,
  run: Run,
  artifacts: Artifact[],
  stageNames: string[],
): RunCommit[] {
  const fromArtifacts = new Map<string, string>();
  for (const a of artifacts) {
    const p = a.payload as Partial<DiffPayload> | null;
    if (p?.commitSha && p.commitSha !== p.baseSha) fromArtifacts.set(p.commitSha, a.producedBy);
  }
  const firstParagraph = (text: string) => text.split(/\n\s*\n/)[0];
  const subjectToStage = new Map(
    stageNames.map((stage) => [norm(firstParagraph(`[${stage}] ${run.task}`)), stage]),
  );
  const from = Math.floor(new Date(run.createdAt).getTime() / 1000) - 5;
  const to = Math.ceil(new Date(run.updatedAt).getTime() / 1000) + 60;

  const found: RunCommit[] = [];
  for (const c of gitRecentCommits(cwd).reverse()) {
    if (c.at < from || c.at > to) continue;
    const stage = fromArtifacts.get(c.sha) ?? subjectToStage.get(norm(c.subject));
    if (stage) found.push({ stage, sha: c.sha, subject: c.subject, kind: 'stage' });
  }
  return found;
}

/** Whether the owner's rollback is off the table for this run as a whole, and why. */
function blockedReason(run: Run, task: Task | undefined): string | null {
  if (run.status === 'running' || run.status === 'queued' || task?.status === 'running') {
    return '지금 진행 중인 작업이라 되돌릴 수 없어요 — 멈춘 뒤에 다시 시도해 주세요';
  }
  if (run.prMergedAt) {
    // M59-E: a separate-workspace result let in without a PR was merged locally.
    return run.prNumber == null && task?.workBranch
      ? '이미 내 폴더에 반영한 작업이라 여기서는 되돌릴 수 없어요'
      : '이미 GitHub에 반영(머지)한 작업이라 되돌릴 수 없어요 — 되돌리려면 GitHub에서 직접 되돌려 주세요';
  }
  // Another task of the same folder may be mid-stage: its agents are editing the
  // very files a revert would touch, and git cannot see that until they commit.
  if (task && listTasksByWorkspace(task.workspacePath).some((t) => t.id !== task.id && t.status === 'running')) {
    return '같은 폴더에서 다른 작업이 진행 중이라 지금은 되돌릴 수 없어요 — 그 작업이 멈추거나 끝난 뒤에 다시 시도해 주세요';
  }
  return null;
}

function stageStatus(
  run: Run,
  stage: PlannedStage,
  artifactTypes: Set<ArtifactType>,
): StageStatus {
  if (stage.produces && artifactTypes.has(stage.produces)) return 'completed';
  if (run.currentStage === stage.stage) {
    if (run.status === 'running') return 'running';
    if (run.status === 'failed' || run.status === 'cancelled') return 'failed';
  }
  return 'pending';
}

/** Reads the run's stages. Returns undefined when the run does not exist. */
export function inspectRunStages(runId: string): RunStageInspection | undefined {
  const run = getRun(runId);
  if (!run) return undefined;
  const task = getTaskByRunId(runId);
  const artifacts = listArtifactsByRun(runId);
  const planned = plannedStages(run, task, artifacts);
  const names = planned.map((p) => p.stage);
  const artifactTypes = new Set(artifacts.map((a) => a.type));
  const times = new Map(listStageTimes(runId).map((t) => [t.stage, t]));
  const cwd = task ? workingFolderOf(task) : undefined;

  // Commits: the pipeline's own record, or — for a run from before M55 — what
  // the workspace's history says. A folder that cannot be read leaves them empty
  // (and says so in the log), never half-filled.
  let recorded: RunCommit[] = listRunCommits(runId);
  const folderThere = cwd !== undefined && existsSync(cwd);
  const blocked = blockedReason(run, task);
  if (recorded.length === 0 && folderThere && blocked === null) {
    try {
      recorded = locateLegacyCommits(cwd, run, artifacts, names);
    } catch (err) {
      console.warn(`[stages] run ${runId}: 작업 폴더의 커밋을 찾지 못했어요 — ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Which of them still count: in this branch's history and not already undone.
  // Only worth asking git when a rollback is possible at all.
  let live: RunCommit[] = [];
  if (blocked === null && folderThere && recorded.length > 0) {
    try {
      const reverted = gitRevertedShas(cwd);
      live = recorded.filter(
        (c) =>
          !reverted.some((r) => c.sha.startsWith(r) || r.startsWith(c.sha)) &&
          gitIsAncestorOfHead(cwd, c.sha),
      );
    } catch (err) {
      console.warn(`[stages] run ${runId}: 커밋이 아직 폴더에 있는지 확인하지 못했어요 — ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const liveCommits: StageCommit[] = live.map((c) => ({ ...c, index: names.indexOf(c.stage) }));

  const records: StageRecord[] = planned.map((p, i) => {
    const status = stageStatus(run, p, artifactTypes);
    const own = recorded.filter((c) => c.stage === p.stage);
    const time = times.get(p.stage);
    const artifact = p.produces ? [...artifacts].reverse().find((a) => a.type === p.produces) : undefined;
    const started = status === 'pending' ? null : (time?.startedAt ?? null);
    const ended = status === 'pending' || status === 'running' ? null : (time?.endedAt ?? artifact?.createdAt ?? null);
    return {
      stage: p.stage,
      role: p.stage,
      status,
      startedAt: started,
      endedAt: ended,
      commitSha: (own.find((c) => c.kind === 'stage') ?? own[own.length - 1])?.sha ?? null,
      canRollbackTo:
        blocked === null && status === 'completed' && liveCommits.some((c) => c.index > i),
    };
  });

  return { run, task, records, liveCommits, planned, blockedReason: blocked };
}

export type RollbackOutcome =
  | { ok: true; result: RollbackResult; task: Task | undefined }
  | { ok: false; status: 400 | 404 | 409; error: string; task?: Task | undefined };

/**
 * Takes the workspace back to just after `toStage` by reverting — never
 * resetting — the commits made after it, newest first. Synchronous start to
 * finish on purpose: nothing else in this process can touch the folder or the
 * queue while it works, and a second rollback request simply finds the first
 * one's reverts already in place.
 */
export function rollbackRunToStage(runId: string, toStage: string): RollbackOutcome {
  const inspection = inspectRunStages(runId);
  if (!inspection) return { ok: false, status: 404, error: `Run "${runId}" not found` };
  const { run, task, records, liveCommits, planned } = inspection;

  const index = records.findIndex((r) => r.stage === toStage);
  if (index < 0) return { ok: false, status: 400, error: `"${toStage}"는 이 작업의 단계가 아니에요` };
  if (inspection.blockedReason) return { ok: false, status: 409, error: inspection.blockedReason };
  if (!records[index].canRollbackTo) {
    return {
      ok: false,
      status: 409,
      error: `${stageKo(toStage)} 단계 뒤로는 되돌릴 변경이 없어요 (이미 되돌렸거나, 끝나지 않은 단계예요)`,
    };
  }
  // canRollbackTo already implies recorded commits, which implies a task — but
  // say it in code rather than lean on that.
  if (!task) return { ok: false, status: 409, error: '이 실행의 작업을 찾을 수 없어요' };
  const cwd = workingFolderOf(task);
  if (!existsSync(cwd)) return { ok: false, status: 409, error: `작업 폴더를 찾을 수 없어요: ${cwd}` };

  let dirty: boolean;
  try {
    dirty = gitHasChanges(cwd);
  } catch (err) {
    return { ok: false, status: 409, error: `작업 폴더의 상태를 확인하지 못했어요 · ${err instanceof Error ? err.message : String(err)}` };
  }
  if (dirty) {
    return {
      ok: false,
      status: 409,
      error: '작업 폴더에 저장하지 않은 변경이 있어서 되돌릴 수 없어요 — 먼저 커밋하거나 정리한 뒤 다시 시도해 주세요',
    };
  }

  // Everything from the first commit of a later stage onward — including a
  // fix-up pass an earlier stage's engineer made after that point, which sits
  // on top of what is being undone.
  const cut = liveCommits.findIndex((c) => c.index > index);
  const toRevert = liveCommits.slice(cut).reverse();

  const reverted: string[] = [];
  for (const commit of toRevert) {
    const done = gitRevert(cwd, commit.sha);
    if (!done.ok) {
      if (reverted.length === 0) {
        return {
          ok: false,
          status: 409,
          error: `${stageKo(commit.stage)} 단계의 변경을 되돌리다가 충돌이 나서 아무것도 바꾸지 않고 멈췄어요 · ${done.error}`,
        };
      }
      // Newest-first means what is left is a real earlier state of the folder,
      // not a mixture — but the owner has to know it stopped half way.
      const updated = markNeedsReview(
        runId,
        task,
        `되돌리다가 중간에 멈췄어요 (${reverted.length}/${toRevert.length}개 되돌림) — 작업 폴더를 확인해 주세요`,
      );
      return {
        ok: false,
        status: 409,
        task: updated,
        error:
          `${stageKo(commit.stage)} 단계의 변경을 되돌리다가 충돌이 나서 멈췄어요. ` +
          `앞의 ${reverted.length}개는 이미 되돌렸고 충돌한 변경은 건드리지 않았어요 — 작업 폴더를 직접 확인해 주세요 · ${done.error}`,
      };
    }
    reverted.push(commit.sha);
  }

  // The later stages' artifacts describe code that is gone now. Dropping them
  // is what makes 다시 시도 redo those stages instead of skipping them as done
  // and handing back the same, now-empty, result.
  deleteArtifactsByTypes(
    runId,
    [...planned.slice(index + 1).flatMap((p) => (p.produces ? [p.produces] : [])), 'rework', 'test-fix'],
  );
  // M59: a stage cut short after this point left [wip] notes that now point at
  // reverted work; the redo starts clean instead of "continuing" from them.
  discardResumeNotes(runId);
  // M61: an extra fix pass granted for the reverted work is void with it.
  discardRetryPasses(runId);
  const updated = markNeedsReview(
    runId,
    task,
    `${stageKo(toStage)} 단계 직후로 되돌렸어요 (${reverted.length}개 되돌림) — 확인해 주세요`,
  );
  const head = gitHeadSha(cwd);
  // M59-E: what 내 폴더에 반영 merges is where the work now ends, reverts included.
  if (task.workBranch && cwd !== task.workspacePath) setTaskWorkHead(task.id, head);
  return { ok: true, result: { reverted, head }, task: updated };
}

/**
 * Where a task's commits are: its own worktree while it has one (a separate
 * workspace task, M55/M59-E), the folder itself otherwise. The worktree's
 * branch is the history its stage commits are part of — the folder's HEAD
 * does not have them until they are let in.
 */
function workingFolderOf(task: Task): string {
  const worktree = getTaskWorktreePath(task.id);
  return worktree && existsSync(worktree) ? worktree : task.workspacePath;
}

/** A rollback changed the work, so the owner is asked to look: needs-review, with the reason on the run. */
function markNeedsReview(runId: string, task: Task | undefined, reason: string): Task | undefined {
  // M62: what was verified describes code that has since been taken back.
  deleteVerification(runId);
  updateRunLastPauseReason(runId, reason);
  return task ? updateTask(task.id, { status: 'needs-review' }) : undefined;
}
