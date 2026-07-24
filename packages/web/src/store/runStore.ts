import { create } from 'zustand';
import type { Artifact, QuotaState, RunStatus, Task, WsEvent } from '@aiteam/shared';
import {
  getArtifacts,
  getPresets,
  getQuota,
  getRun,
  getTasks,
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
  selectedArtifactId: string | null;
  haltReason: string | null;
  tasks: Task[];
  quota: QuotaState | null;
  authErrorMessage: string | null;
  activityLog: ActivityEntry[];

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

/** One human-readable line in the live activity feed (the side "진행 상황" panel). */
export interface ActivityEntry {
  id: string;
  icon: string;
  text: string;
  at: string;
}

const AGENT_KO: Record<string, string> = {
  ceo: 'CEO',
  pm: 'PM',
  backend: '백엔드',
  frontend: '프론트엔드',
  techlead: '테크리드',
  designer: '디자이너',
  qa: 'QA',
  devops: '데브옵스',
};
const ARTIFACT_KO: Record<string, string> = {
  plan: '요구사항 명세',
  design: '디자인 시안',
  diff: '코드 변경',
  review: '리뷰',
  direction: '방향 판정',
  rework: '수정 작업',
  'test-result': '테스트 결과',
};

function agentKo(name: string): string {
  return AGENT_KO[name] ?? name;
}
function timeKo(iso: string): string {
  return new Date(iso).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
}
function shortTask(task: string): string {
  return task.length > 24 ? `${task.slice(0, 24)}…` : task;
}

/** Maps a WsEvent to a friendly Korean feed line, or null for events not worth narrating. */
function narrate(e: WsEvent): { icon: string; text: string } | null {
  switch (e.type) {
    case 'run-started':
      return { icon: '🚀', text: `새 작업 시작 — "${shortTask(e.task)}"` };
    case 'stage-started':
      return { icon: '✏️', text: `${agentKo(e.agent)}가 일을 시작했어요` };
    // A completed stage speaks for itself in the team chat (its artifact
    // becomes the agent's message), so only narrate the abnormal case.
    case 'stage-completed':
      return e.status === 'completed' ? null : { icon: '⏸️', text: `${agentKo(e.agent)} 작업을 멈췄어요` };
    case 'artifact-created':
      return null;
    case 'run-completed':
      return e.status === 'completed'
        ? { icon: '🎉', text: '작업을 끝냈어요!' }
        : { icon: '❌', text: '작업이 실패했어요' };
    case 'quota-exhausted':
      return { icon: '🔴', text: '토큰 한도를 다 썼어요 — 잠깐 쉬어요' };
    case 'sleeping':
      return { icon: '😴', text: `쉬는 중 — ${timeKo(e.sleepUntil)}에 깨어나 이어서 해요` };
    case 'waking':
      return { icon: '⏰', text: '한도가 열렸어요 — 깨어나는 중' };
    case 'resumed':
      return { icon: '▶️', text: '하던 곳부터 이어서 작업해요' };
    case 'auth-error':
      return { icon: '🔑', text: '로그인 열쇠 문제로 멈췄어요' };
    case 'task-queued':
      return { icon: '➕', text: '새 작업이 큐에 추가됐어요' };
    case 'task-completed':
      return e.status === 'completed' ? { icon: '🏁', text: '큐 작업 하나를 끝냈어요' } : null;
    default:
      return null;
  }
}

export const useRunStore = create<RunStoreState>((set, get) => ({
  presets: [],
  currentRun: null,
  stages: [],
  artifacts: [],
  selectedArtifactId: null,
  haltReason: null,
  tasks: [],
  quota: null,
  authErrorMessage: null,
  activityLog: [],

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
   * (i.e. mid-flight or napping) — fetch its run + artifacts and
   * derive per-stage status (a stage is 'done' once its artifact exists;
   * run.currentStage is the one in progress).
   */
  hydrate: async () => {
    const [presets, tasks, quota] = await Promise.all([getPresets(), getTasks(), getQuota()]);
    set({ presets, tasks, quota });

    // Restore the most relevant run so a refresh doesn't look like a reset.
    // Priority: a run in progress > a napping one > the most recently touched
    // task that has a run. The last case is the common one people hit — you
    // come back after a task FINISHED, and without it the office and team
    // chat would be blank even though the work is done and in the queue.
    const withRun = [...tasks]
      .filter((t) => t.runId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const active =
      tasks.find((t) => t.status === 'running') ??
      tasks.find((t) => t.status === 'paused') ??
      withRun[0];
    const runId = active?.runId ?? quota.activeRunId ?? null;
    if (!runId) return;

    const run = await getRun(runId);
    if (!run) return;
    const artifacts = await getArtifacts(runId);

    // 'auto' runs compose a pipeline whose name (e.g. "auto-fullstack-large")
    // is NOT in the static /api/presets list, so preset lookup returns
    // undefined and no desk would light up on refresh. Fall back to what we
    // can still know from the run itself: every artifact already produced is a
    // finished stage, and run.currentStage is the one in progress. That's
    // enough to light the right desk even without the full stage list.
    const preset = presets.find((p) => p.name === run.preset);
    let stages: StageState[];
    if (preset) {
      stages = preset.stages.map((s) => {
        const done = artifacts.some((a) => a.type === s.produces);
        const status: StageUiStatus = done ? 'done' : run.currentStage === s.stage ? 'running' : 'pending';
        return { stage: s.stage, agent: s.stage, status };
      });
    } else {
      const byStage = new Map<string, StageUiStatus>();
      for (const a of artifacts) byStage.set(a.producedBy, 'done');
      if (run.currentStage && run.status === 'running') byStage.set(run.currentStage, 'running');
      stages = [...byStage].map(([stage, status]) => ({ stage, agent: stage, status }));
    }

    // The activity feed is live-only (WS has no replay), so a refresh would
    // show it empty. Seed a short summary of the current state so the "진행
    // 상황" panel isn't blank when you reopen mid-run.
    const now = new Date().toISOString();
    const entry = (icon: string, text: string): ActivityEntry => ({
      id: crypto.randomUUID(),
      icon,
      text,
      at: now,
    });
    const seed: ActivityEntry[] = [];
    if (quota.sleeping && quota.sleepUntil) {
      seed.push(entry('😴', `쉬는 중 — ${timeKo(quota.sleepUntil)}에 깨어나 이어서 해요`));
    } else if (run.status === 'running' && run.currentStage) {
      seed.push(entry('▶️', `${agentKo(run.currentStage)}가 작업 중이에요`));
    } else if (run.status === 'completed') {
      seed.push(entry('🎉', '지난 작업을 끝냈어요'));
    }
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
      activityLog: seed,
    });
  },

  /**
   * Applies a single WsEvent to the store. This is the pipeline's entire
   * real-time contract with the UI — no other channel updates run state.
   * artifact-created also triggers a REST refetch, since that event carries
   * only metadata and the chat needs the artifact payloads.
   */
  applyEvent: (event: WsEvent) => {
    // Narrate the event into the live activity feed (newest first, capped).
    const line = narrate(event);
    if (line) {
      set((st) => ({
        activityLog: [
          { id: crypto.randomUUID(), icon: line.icon, text: line.text, at: new Date().toISOString() },
          ...st.activityLog,
        ].slice(0, 60),
      }));
    }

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

