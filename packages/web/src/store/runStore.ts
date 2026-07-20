import { create } from 'zustand';
import type { Artifact, QuotaState, RunStatus, Task, WsEvent } from '@aiteam/shared';
import {
  getArtifacts,
  getLedger,
  getPresets,
  getQuota,
  getRun,
  getTasks,
  type LedgerEntry,
  type PresetSummary,
} from '../api/client';

export type StageUiStatus = 'pending' | 'running' | 'done' | 'failed';

export interface StageState {
  stage: string;
  agent: string;
  status: StageUiStatus;
}

export interface CurrentRun {
  id: string;
  preset: string;
  task: string;
  status: RunStatus;
  tokenBudget: number;
  costBudgetUsd: number;
  tokensUsed: number;
  costUsedUsd: number;
}

interface RunStoreState {
  presets: PresetSummary[];
  currentRun: CurrentRun | null;
  stages: StageState[];
  artifacts: Artifact[];
  ledger: LedgerEntry[];
  selectedArtifactId: string | null;
  haltReason: string | null;
  tasks: Task[];
  quota: QuotaState | null;
  authErrorMessage: string | null;

  loadPresets: () => Promise<void>;
  loadTasks: () => Promise<void>;
  loadQuota: () => Promise<void>;
  /** Rebuilds live state after a page refresh from REST (WS has no replay). */
  hydrate: () => Promise<void>;
  applyEvent: (event: WsEvent) => void;
  selectArtifact: (id: string | null) => void;
}

function stagesForPreset(presets: PresetSummary[], presetName: string): StageState[] {
  const preset = presets.find((p) => p.name === presetName);
  if (!preset) return [];
  return preset.stages.map((s) => ({ stage: s.stage, agent: s.stage, status: 'pending' as const }));
}

function upsertStage(
  stages: StageState[],
  stage: string,
  agent: string,
  status: StageUiStatus,
): StageState[] {
  const index = stages.findIndex((s) => s.stage === stage);
  if (index === -1) {
    return [...stages, { stage, agent, status }];
  }
  const next = [...stages];
  next[index] = { ...next[index], agent, status };
  return next;
}

export const useRunStore = create<RunStoreState>((set, get) => ({
  presets: [],
  currentRun: null,
  stages: [],
  artifacts: [],
  ledger: [],
  selectedArtifactId: null,
  haltReason: null,
  tasks: [],
  quota: null,
  authErrorMessage: null,

  loadPresets: async () => {
    const presets = await getPresets();
    set({ presets });
  },

  loadTasks: async () => {
    const tasks = await getTasks();
    set({ tasks });
  },

  loadQuota: async () => {
    const quota = await getQuota();
    set({ quota });
  },

  /**
   * On (re)load the WebSocket only carries *future* events, so a refresh
   * mid-run would otherwise show an empty office. Rebuild the current-run view
   * from REST: load presets/tasks/quota, then — if a task is running or paused
   * (i.e. mid-flight or napping) — fetch its run + artifacts + ledger and
   * derive per-stage status (a stage is 'done' once its artifact exists;
   * run.currentStage is the one in progress).
   */
  hydrate: async () => {
    const [presets, tasks, quota] = await Promise.all([getPresets(), getTasks(), getQuota()]);
    set({ presets, tasks, quota });

    const active =
      tasks.find((t) => t.status === 'running') ?? tasks.find((t) => t.status === 'paused');
    const runId = active?.runId ?? quota.activeRunId ?? null;
    if (!runId) return;

    const run = await getRun(runId);
    if (!run) return;
    const [artifacts, ledger] = await Promise.all([getArtifacts(runId), getLedger(runId)]);

    const preset = presets.find((p) => p.name === run.preset);
    const stages: StageState[] = (preset?.stages ?? []).map((s) => {
      const done = artifacts.some((a) => a.type === s.produces);
      const status: StageUiStatus = done ? 'done' : run.currentStage === s.stage ? 'running' : 'pending';
      return { stage: s.stage, agent: s.stage, status };
    });

    set({
      currentRun: {
        id: run.id,
        preset: run.preset,
        task: run.task,
        status: run.status,
        tokenBudget: run.tokenBudget,
        costBudgetUsd: run.costBudgetUsd,
        tokensUsed: run.tokensUsed,
        costUsedUsd: run.costUsedUsd,
      },
      stages,
      artifacts,
      ledger,
    });
  },

  /**
   * Applies a single WsEvent to the store. This is the pipeline's entire
   * real-time contract with the UI — no other channel updates run state.
   * A couple of event types (artifact-created, budget-updated) also trigger
   * a REST refetch of the fuller resource (artifact payloads, ledger rows
   * with per-call model ids) since the WS event itself only carries metadata.
   */
  applyEvent: (event: WsEvent) => {
    switch (event.type) {
      case 'run-started': {
        set({
          currentRun: {
            id: event.runId,
            preset: event.preset,
            task: event.task,
            status: 'running',
            tokenBudget: event.tokenBudget,
            costBudgetUsd: event.costBudgetUsd,
            tokensUsed: 0,
            costUsedUsd: 0,
          },
          stages: stagesForPreset(get().presets, event.preset),
          artifacts: [],
          ledger: [],
          selectedArtifactId: null,
          haltReason: null,
        });
        break;
      }

      case 'stage-started': {
        set({ stages: upsertStage(get().stages, event.stage, event.agent, 'running') });
        break;
      }

      case 'stage-completed': {
        const status: StageUiStatus = event.status === 'completed' ? 'done' : 'failed';
        set({ stages: upsertStage(get().stages, event.stage, event.agent, status) });
        break;
      }

      case 'artifact-created': {
        const runId = get().currentRun?.id;
        if (runId) {
          getArtifacts(runId)
            .then((artifacts) => set({ artifacts }))
            .catch(() => {
              // Non-fatal: the artifact list will just be stale until the next successful refetch.
            });
        }
        break;
      }

      case 'budget-updated': {
        const run = get().currentRun;
        if (run) {
          set({
            currentRun: {
              ...run,
              tokensUsed: event.tokensUsed,
              tokenBudget: event.tokenBudget,
              costUsedUsd: event.costUsedUsd,
              costBudgetUsd: event.costBudgetUsd,
            },
          });
        }
        const runId = get().currentRun?.id;
        if (runId) {
          // Ledger rows carry the actual per-call model id, which no WsEvent
          // does — this refetch is what powers the "current model" badges.
          getLedger(runId)
            .then((ledger) => set({ ledger }))
            .catch(() => {});
        }
        break;
      }

      case 'run-completed': {
        const run = get().currentRun;
        if (run && run.id === event.runId) {
          set({ currentRun: { ...run, status: event.status } });
        }
        break;
      }

      case 'run-halted': {
        const run = get().currentRun;
        if (run && run.id === event.runId) {
          // A rate-limit pause (carries resetsAt) is a *paused* run that will
          // auto-resume — not a hard 'halted' stop. See M8 scheduler.
          const status: RunStatus = event.resetsAt != null ? 'paused' : 'halted';
          set({ currentRun: { ...run, status }, haltReason: event.reason });
        }
        break;
      }

      // M7 task-queue events don't carry the full Task row, so just refetch
      // the list — same lightweight "event -> REST refetch" pattern already
      // used for artifact-created/budget-updated above.
      case 'task-queued':
      case 'task-updated':
      case 'task-started':
      case 'task-completed': {
        getTasks()
          .then((tasks) => set({ tasks }))
          .catch(() => {});
        break;
      }

      // --- M8/M9 quota + sleep/wake events. None carry the full QuotaState,
      // so refetch the authoritative snapshot (same event -> REST refetch
      // pattern used above). ---
      case 'quota-updated':
      case 'quota-exhausted':
      case 'sleeping':
      case 'waking':
      case 'resumed': {
        getQuota()
          .then((quota) => set({ quota }))
          .catch(() => {});
        // A successful resume means auth is fine again — clear any stale banner.
        if (event.type === 'resumed') set({ authErrorMessage: null });
        break;
      }

      case 'auth-error': {
        set({ authErrorMessage: event.message });
        getQuota()
          .then((quota) => set({ quota }))
          .catch(() => {});
        break;
      }
    }
  },

  selectArtifact: (id: string | null) => set({ selectedArtifactId: id }),
}));

/** Latest model id used by a given agent, derived from ledger rows (most recent first). */
export function latestModelForAgent(ledger: LedgerEntry[], agent: string): string | undefined {
  let latest: LedgerEntry | undefined;
  for (const entry of ledger) {
    if (entry.agent !== agent) continue;
    if (!latest || entry.createdAt > latest.createdAt) latest = entry;
  }
  return latest?.model;
}
