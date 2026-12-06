import type {
  ActivityEntry,
  Artifact,
  ArtifactType,
  Run,
  StageRecord,
  SteerNote,
  Task,
} from '@aiteam/shared';
import type { BacklogItem, RoleTrends, RunBrief, TeamLesson } from '../api/client';

/**
 * Everything the demo "server" knows, in memory. The API handlers read and
 * change this; the scenario changes it as the story moves along.
 */
export interface DemoState {
  /** When the demo page opened — the usage window is measured from here. */
  bootAt: number;
  tasks: Task[];
  runs: Record<string, Run>;
  stages: Record<string, StageRecord[]>;
  artifacts: Record<string, Artifact[]>;
  activity: Record<string, ActivityEntry[]>;
  steer: Record<string, SteerNote[]>;
  backlog: BacklogItem[];
  lessons: TeamLesson[];
  trends: RoleTrends[];
  /** Folders shown first in the folder picker. */
  recentWorkspaces: string[];
  /** Folders "found" on the machine, offered after the recent ones. */
  discoveredWorkspaces: string[];
  quota: { claudeTokens: number; codexTokens: number };
  /** Median minutes of recent finished runs, for the forecast. */
  typicalRunMinutes: number;
  counters: { task: number; activity: number; steer: number; artifact: number; run: number };
  /** The run the scenario started after the live one finished, if any. */
  followRunId: string | null;
}

/** The stage → artifact type each teammate hands over. */
export const ARTIFACT_FOR_STAGE: Record<string, ArtifactType> = {
  pm: 'plan',
  designer: 'design',
  backend: 'diff',
  frontend: 'ui-diff',
  devops: 'diff',
  qa: 'test-result',
  techlead: 'review',
  security: 'security-review',
  ceo: 'direction',
};

/** Stages that change files in the folder and so leave a commit behind. */
export const COMMITTING_STAGES = new Set(['designer', 'backend', 'frontend', 'devops', 'qa']);

/** Order the queue the way the server does: higher priority first, then the order they came in. */
export function sortedTasks(state: DemoState): Task[] {
  return [...state.tasks].sort((a, b) => b.priority - a.priority || a.position - b.position);
}

/**
 * Tasks held back because an earlier task in the same folder failed — the
 * same rule the real queue uses, so the "막혀 있어요" rows show up.
 */
export function blockedTaskIds(state: DemoState): string[] {
  const failedPositions = new Map<string, number>();
  for (const t of state.tasks) {
    if (t.status !== 'failed') continue;
    const seen = failedPositions.get(t.workspacePath);
    if (seen === undefined || t.position < seen) failedPositions.set(t.workspacePath, t.position);
  }
  return state.tasks
    .filter((t) => t.status === 'pending' && (failedPositions.get(t.workspacePath) ?? Infinity) < t.position)
    .map((t) => t.id);
}

/** The next task the "scheduler" would start: first waiting one that is not blocked. */
export function nextPendingTask(state: DemoState): Task | undefined {
  const blocked = new Set(blockedTaskIds(state));
  return sortedTasks(state).find((t) => t.status === 'pending' && !blocked.has(t.id));
}

export function runBriefOf(run: Run): RunBrief {
  return {
    prNumber: run.prNumber,
    prUrl: run.prUrl,
    prMergedAt: run.prMergedAt,
    lastPauseReason: run.lastPauseReason,
    currentStage: run.currentStage,
  };
}

export function taskById(state: DemoState, id: string): Task | undefined {
  return state.tasks.find((t) => t.id === id);
}

export function taskForRun(state: DemoState, runId: string): Task | undefined {
  return state.tasks.find((t) => t.runId === runId);
}
