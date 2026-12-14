import { create } from 'zustand';
import { friendlyError } from '../format';
import { FOLDER_HEALTH_SOURCE, type Artifact, type OwnerQuestion, type QuotaState, type Run, type RunStatus, type Task, type WsEvent } from '@aiteam/shared';
import {
  askAssistant,
  getArtifacts,
  getOpenQuestions,
  getPresets,
  getQuota,
  getRun,
  getStages,
  getTasks,
  getVerification,
  type AskTurn,
  type AssistantAction,
  type PresetSummary,
  type RunBrief,
  type TaskListResult,
} from '../api/client';
import { roleKo, withParticle } from '../agents';
import { notify } from '../notifications';
import { useJourneyStore } from './journeyStore';
import { useStaffFeed } from './staffFeedStore';
import { coalesce, type Coalesced } from './coalesce';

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
  /** When the run began and last changed — the chat says "8월 8일" for an old one. */
  createdAt: string;
  updatedAt: string;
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
  /**
   * taskIds a cancel was requested for but hasn't been confirmed yet (M12) —
   * interrupting a live agent session isn't instant. Cleared the moment the
   * task's real status changes (any task-updated/task-completed refetch
   * replaces this with whatever the server actually reports), so it can never
   * get stuck showing "취소하는 중" after the row has already moved on.
   */
  cancelRequested: Set<string>;
  /**
   * False until the first hydrate() settles. Everything below reads real
   * server state, so before that the counters are structurally zero — which
   * rendered as "끝낸 일 0 / 할 일 없음" and made a machine that had worked all
   * night look idle for a beat. Components show a placeholder instead.
   */
  hydrated: boolean;
  /**
   * Bumped whenever a teammate finishes an idle-time study (M16). Panels watch
   * this instead of the study carrying its notes through the socket — the
   * event only reports that something changed, same as artifact-created.
   */
  studyTick: number;
  /** Bumped when idle-time work changes the suggestions (M59 health check) — the panel refetches on it. */
  backlogTick: number;
  /**
   * M60: what the side lists actually depend on, instead of "the task list
   * changed". A task joining the queue (a suggestion may have become it) and
   * a task finishing (its run filed lessons and suggestions) are the only
   * task events that change 할 일 제안 / 팀이 배운 것; a stage starting does not.
   */
  queuedTick: number;
  finishedTick: number;
  /**
   * Bumped after the socket came back from a drop (M60). Messages sent while
   * it was down are gone for good, so everything that waits on them reads
   * once more instead of staying stale until the next unrelated event.
   */
  resyncTick: number;
  /** Catches up after a socket reconnect: list, quota, questions, the run on screen. */
  resync: () => Promise<void>;
  /**
   * Tasks the scheduler is holding back because something earlier in the same
   * folder failed (M17). Derived server-side and refetched with the list.
   */
  blockedTaskIds: Set<string>;
  /** Each task's run as the queue needs it — PR and stop reason — keyed by runId (M47). */
  runBriefs: Record<string, RunBrief>;
  /**
   * M59 질문 카드: questions a teammate is waiting on the owner for right now,
   * across every run, oldest first. Loaded on hydrate, then kept by the
   * question-asked / question-resolved events.
   */
  questions: OwnerQuestion[];
  loadQuestions: () => Promise<void>;
  /** Drops a question the moment it is settled (an answer went through), ahead of its event. */
  dropQuestion: (id: string) => void;
  /**
   * The owner's own conversation with the assistant (M19). Kept in the store
   * so it merges into the team chat chronologically — one surface where the
   * agents report and the owner can ask, rather than a second chat box.
   *
   * Kept in sessionStorage rather than nowhere (M25). The thread really is
   * about right now, so it should not follow the owner into next week — but
   * "right now" survives a refresh, and it used to not: reloading threw away
   * both the answer and any proposal that had not been clicked yet, so a
   * suggestion the owner was still thinking about vanished for pressing F5.
   * sessionStorage is exactly that scope: this tab, this sitting.
   */
  askLog: AskEntry[];
  appendAsk: (entry: AskEntry) => void;
  /** Swaps a "생각하는 중…" placeholder for the real answer, in place. */
  resolveAsk: (id: string, text: string, actions?: AssistantAction[]) => void;
  /**
   * Asks the assistant and threads the reply back into the log (M33).
   *
   * Lives here rather than inside the composer because the composer is no
   * longer the only thing that asks: the briefing's rows do too, and a flow
   * that only one component can start is a flow every other component has to
   * reimplement.
   */
  sendAsk: (message: string) => Promise<void>;
  /** True while a question is in flight — one at a time, from any entry point. */
  asking: boolean;
  /** Puts a question in the composer *without* sending it. Distinct gesture from sendAsk. */
  askDraft: string | null;
  setAskDraft: (text: string | null) => void;
  /**
   * Puts an instruction in the "할 일 맡기기" form without submitting it (M26).
   * A suggestion with no folder cannot be queued in one click — this carries
   * the text to the form where the folder gets chosen.
   */
  taskDraft: string | null;
  setTaskDraft: (text: string | null) => void;
  /**
   * The folder the owner narrowed the queue to from the folder tree (M54);
   * null = every folder. A full workspace path, as tasks carry it.
   */
  folderFilter: string | null;
  setFolderFilter: (path: string | null) => void;

  loadPresets: () => Promise<void>;
  loadTasks: () => Promise<void>;
  loadQuota: () => Promise<void>;
  /**
   * Opens one run's record — its team chat and stage list — in place of
   * whatever is showing (M46). Before this the only run you could ever look
   * at was the most recently touched one: there was no way to go back and
   * read what the team said about any other task.
   */
  viewRun: (runId: string) => Promise<void>;
  /** Which run the owner opened by hand, if any; null = following the live one. */
  viewedRunId: string | null;
  /** Rebuilds live state after a page refresh from REST (WS has no replay). */
  hydrate: () => Promise<void>;
  applyEvent: (event: WsEvent) => void;
  selectArtifact: (id: string | null) => void;
}

/** What the team is actually doing right now. */
export type TeamActivity = 'working' | 'sleeping' | 'idle';

export interface TeamState {
  activity: TeamActivity;
  /** Badge copy, already phrased for a non-technical reader. */
  label: string;
  /** Tasks not finished yet (running + waiting). */
  pending: number;
  /**
   * How many workspaces are being worked on right now (M13).
   *
   * Since M12 the scheduler runs several DISTINCT workspaces at once, but the
   * whole dashboard is built around a single `currentRun`, so a second project
   * making progress was completely invisible. One running task == one active
   * workspace: the scheduler never lets two tasks share a workspace (see
   * server scheduler/index.ts), so counting rows is exact, no new API needed.
   */
  runningCount: number;
}

/**
 * Derives the team's real state.
 *
 * Every status badge used to read this off `quota.sleeping` alone, which made
 * "not rate-limited" mean "working" — so an empty, finished queue still
 * reported 일하는 중 with a pulsing dot. Three states are needed, and only the
 * task list can distinguish the last two.
 */
export function selectTeamState(state: {
  tasks: Task[];
  quota: QuotaState | null;
  currentRun: CurrentRun | null;
}): TeamState {
  const pending = state.tasks.filter(
    (t) => t.status === 'pending' || t.status === 'running' || t.status === 'paused',
  ).length;
  const runningCount = state.tasks.filter((t) => t.status === 'running').length;

  if (state.quota?.sleeping) {
    return { activity: 'sleeping', label: '쉬는 중', pending, runningCount };
  }

  const running = runningCount > 0 || state.currentRun?.status === 'running';
  if (running) {
    // Name the second project only when there IS one — "일하는 중" stays the
    // plain, familiar label for the ordinary single-task case.
    return {
      activity: 'working',
      label: runningCount > 1 ? `일하는 중 · ${runningCount}곳` : '일하는 중',
      pending,
      runningCount,
    };
  }

  return {
    activity: 'idle',
    label: pending > 0 ? '곧 시작해요' : '할 일 없음',
    pending,
    runningCount,
  };
}

/** The quota snapshot plus the login-halt banner it carries (M46). */
/**
 * What the assistant says when the suggestions list changed on its own. The
 * health check (M59) speaks only when it found something broken — closing a
 * fixed one is not news worth a chat line.
 */
export function backlogUpdateMessage(addedCount: number, source?: string): string | null {
  if (addedCount <= 0 || source !== FOLDER_HEALTH_SOURCE) return null;
  return `할 일이 없길래 폴더를 건강검진해 봤어요. 깨진 걸 ${addedCount}개 찾아서 할 일 제안에 올려뒀어요 — 맡기면 바로 고쳐요.`;
}

function quotaPatch(quota: QuotaState): Pick<RunStoreState, 'quota' | 'authErrorMessage'> {
  return { quota, authErrorMessage: quota.authHalt?.message ?? null };
}

/**
 * Per-stage status for a run, derived from what it already produced.
 *
 * 'auto' runs compose a pipeline whose name (e.g. "auto-fullstack-large") is
 * NOT in the static /api/presets list, so preset lookup returns undefined.
 * Fall back to what can still be known from the run itself: every artifact
 * already produced is a finished stage, and run.currentStage is the one in
 * progress.
 */
function stagesForRun(
  run: Run,
  artifacts: Artifact[],
  presets: PresetSummary[],
  /** The stage list an 'auto' run was composed with, when it could be worked out. */
  planned: string[] | null = null,
): StageState[] {
  const preset = presets.find((p) => p.name === run.preset);
  if (preset) {
    return preset.stages.map((s) => {
      const done = artifacts.some((a) => a.type === s.produces);
      const status: StageUiStatus = done ? 'done' : run.currentStage === s.stage ? 'running' : 'pending';
      return { stage: s.stage, agent: s.stage, status };
    });
  }
  const byStage = new Map<string, StageUiStatus>();
  // Planned stages first, so the not-yet-started ones count toward the total —
  // otherwise a refresh mid-run showed "3/3" on a run with four stages to go.
  for (const stage of planned ?? []) byStage.set(stage, 'pending');
  for (const a of artifacts) byStage.set(a.producedBy, 'done');
  if (run.currentStage && run.status === 'running') byStage.set(run.currentStage, 'running');
  return [...byStage].map(([stage, status]) => ({ stage, agent: stage, status }));
}

/**
 * The stage list an 'auto' run was built from, as the server has it (M59) —
 * the run's own stage list, from the same planner the scheduler ran, task
 * options and a follow-up's own words included. Re-planning `run.task` here
 * used to judge a follow-up on its carried-over context and ignore 계획 먼저,
 * so the office could show a team that never ran. Null for named presets
 * (already known) or when it can't say.
 */
async function plannedStagesFor(run: Run, presets: PresetSummary[]): Promise<string[] | null> {
  if (presets.some((p) => p.name === run.preset) || !run.preset.startsWith('auto')) return null;
  try {
    const stages = await getStages(run.id);
    return stages.length > 0 ? stages.map((s) => s.stage) : null;
  } catch {
    return null;
  }
}

function toCurrentRun(run: Run): CurrentRun {
  return {
    id: run.id,
    preset: run.preset,
    task: run.task,
    status: run.status,
    tokenBudget: run.tokenBudget,
    costBudgetUsd: run.costBudgetUsd,
    tokensUsed: run.tokensUsed,
    costUsedUsd: run.costUsedUsd,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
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

/**
 * Whether two task lists are the same as far as the UI is concerned.
 *
 * Most WebSocket events end in a `GET /api/tasks` refetch, which produced a
 * brand-new array every time — a new identity that re-fired every effect
 * depending on `tasks`, even when not one row had changed. On a dashboard
 * left open all night that meant a steady drip of redundant work (the backlog
 * panel refetching itself, PR lookups sweeping the list). Comparing the
 * fields the UI actually renders lets the store hand back the previous array
 * and let React skip the whole cascade.
 */
function sameTaskList(a: Task[], b: Task[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((t, i) => {
    const o = b[i];
    return (
      t.id === o.id &&
      t.status === o.status &&
      t.updatedAt === o.updatedAt &&
      t.title === o.title &&
      t.runId === o.runId
    );
  });
}

/** Replaces `tasks` only when something the UI shows actually differs. */
function setTasksIfChanged(
  set: (fn: (state: RunStoreState) => Partial<RunStoreState>) => void,
  result: TaskListResult,
): void {
  set((st) => {
    const blockedChanged =
      st.blockedTaskIds.size !== result.blockedTaskIds.length ||
      result.blockedTaskIds.some((id) => !st.blockedTaskIds.has(id));
    // A merge changes the run, not the task row, so it has to be compared too.
    // The map is a handful of short fields per finished task — cheap to compare.
    const runsChanged = JSON.stringify(st.runBriefs) !== JSON.stringify(result.runs);
    if (sameTaskList(st.tasks, result.tasks) && !blockedChanged && !runsChanged) return {};
    return {
      tasks: result.tasks,
      blockedTaskIds: new Set(result.blockedTaskIds),
      ...(runsChanged ? { runBriefs: result.runs } : {}),
    };
  });
}

/**
 * A task event's own fields applied to the row it names (M60), so the list
 * shows the new status the moment the event lands. The events carry no whole
 * row (no prompt, folder or order), and the blocked set and run briefs are
 * worked out server-side, so a refetch still follows — but one per burst,
 * not one per message (see refetchTasks). Returns `tasks` itself when the
 * row is unknown or already says this.
 */
export function patchTaskFromEvent(tasks: Task[], event: WsEvent): Task[] {
  let id: string;
  let patch: Partial<Task>;
  switch (event.type) {
    case 'task-updated':
      id = event.taskId;
      patch = { status: event.status, ...(event.updatedAt ? { updatedAt: event.updatedAt } : {}) };
      break;
    case 'task-started':
      id = event.taskId;
      patch = { status: 'running', runId: event.runId, ...(event.startedAt ? { updatedAt: event.startedAt } : {}) };
      break;
    case 'task-completed':
      id = event.taskId;
      patch = {
        status: event.status,
        ...(event.runId ? { runId: event.runId } : {}),
        ...(event.completedAt ? { updatedAt: event.completedAt } : {}),
      };
      break;
    default:
      return tasks;
  }
  const i = tasks.findIndex((t) => t.id === id);
  if (i === -1) return tasks;
  const row = tasks[i];
  if ((Object.keys(patch) as Array<keyof Task>).every((k) => row[k] === patch[k])) return tasks;
  const next = [...tasks];
  next[i] = { ...row, ...patch };
  return next;
}

/** A usage-gate state as one comparable string (quota-updated vs the snapshot held). */
function gateKey(gate: QuotaState['usageGate']): string {
  return gate ? `${gate.kind}:${gate.until}` : '';
}

/**
 * The window in which further reasons to refetch fold into one request (M60).
 * Short enough that a list never lags a real change by a noticeable beat.
 */
let refetchGapMs = 500;
/** Tests only: 0 sends every follow-up fetch at once, so `flush()` sees it. */
export function setRefetchGapMs(ms: number): void {
  refetchGapMs = ms;
}

/** One turn of the owner↔assistant conversation (M19). */
export interface AskEntry {
  id: string;
  at: string;
  role: 'you' | 'assistant';
  text: string;
  /** Assistant turns only: proposals the owner can commit with a click. */
  actions?: AssistantAction[];
  /** Assistant turns only: true while the answer is still being written. */
  pending?: boolean;
}

/**
 * The assistant thread, kept across a reload of this tab (M25).
 *
 * Wrapped in try/catch on both sides: sessionStorage throws in private-mode
 * Safari and when the quota is full, and losing a chat log is never worth
 * taking the dashboard down with it.
 */
const ASK_LOG_KEY = 'aiteam.askLog';
/** Enough to scroll back through, small enough to never be the reason a write fails. */
const ASK_LOG_KEEP = 40;

function loadAskLog(): AskEntry[] {
  try {
    const raw = sessionStorage.getItem(ASK_LOG_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as AskEntry[];
    // A turn that was still being written when the tab reloaded will never
    // arrive — restoring it would leave "생각하는 중…" spinning forever.
    return Array.isArray(parsed) ? parsed.filter((e) => !e.pending) : [];
  } catch {
    return [];
  }
}

function saveAskLog(log: AskEntry[]): void {
  try {
    sessionStorage.setItem(ASK_LOG_KEY, JSON.stringify(log.slice(-ASK_LOG_KEEP)));
  } catch {
    /* full or unavailable — the thread is still on screen, which is what matters */
  }
}

/** One human-readable line in the live activity feed (the side "진행 상황" panel). */
export interface ActivityEntry {
  id: string;
  icon: string;
  text: string;
  at: string;
}

/** Single source of truth for teammate names lives in agents.ts (the roster). */
const agentKo = roleKo;
/** "기획자가" / "서버 담당이" — the particle follows the name's last syllable. */
const subject = (name: string) => withParticle(agentKo(name), '이', '가');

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
      return { icon: '🚀', text: `새 일을 시작했어요 — "${shortTask(e.task)}"` };
    case 'stage-started':
      return { icon: '✏️', text: `${subject(e.agent)} 일을 시작했어요` };
    // A completed stage speaks for itself in the team chat (its artifact
    // becomes the agent's message), so only narrate the abnormal case.
    case 'stage-completed':
      return e.status === 'completed' ? null : { icon: '⏸️', text: `${subject(e.agent)} 하던 일을 멈췄어요` };
    case 'artifact-created':
      return null;
    case 'run-completed':
      // The team stopped working; whether that is "done" is the task's answer
      // (task-completed below) — a 봐주세요 run ends here too.
      return e.status === 'completed'
        ? { icon: '🏁', text: '팀이 작업을 마쳤어요' }
        : { icon: '❌', text: '일이 중간에 잘못됐어요' };
    case 'quota-exhausted':
      return { icon: '🔴', text: '오늘 쓸 수 있는 양을 다 썼어요 — 잠깐 쉬어요' };
    case 'sleeping':
      return { icon: '😴', text: `쉬는 중 — ${timeKo(e.sleepUntil)}에 일어나 이어서 해요` };
    case 'waking':
      return { icon: '⏰', text: '다시 쓸 수 있게 됐어요 — 일어나는 중' };
    case 'resumed':
      return { icon: '▶️', text: '하던 곳부터 이어서 해요' };
    case 'studied':
      return { icon: '📚', text: `${subject(e.role)} 요즘 흐름을 ${e.noteCount}건 정리했어요` };
    case 'auth-error':
      return { icon: '🔑', text: '로그인이 풀려서 멈췄어요' };
    case 'task-queued':
      return { icon: '➕', text: '새 일이 목록에 들어왔어요' };
    case 'task-completed':
      if (e.status === 'completed') return { icon: '🎉', text: '일을 다 끝냈어요!' };
      return e.status === 'needs-review' ? { icon: '👀', text: '다 만들었는데 확인할 게 남았어요' } : null;
    default:
      return null;
  }
}

/** The "다 끝냈어요" notice says how far that was checked (M62) — the event itself does not. */
async function notifyDone(title: string, runId: string | null): Promise<void> {
  let unproven = false;
  if (runId) {
    try {
      unproven = (await getVerification(runId))?.level === 'unverified';
    } catch (err) {
      // The notice matters more than the note on it.
      console.warn('[aiteam] 검증 기록을 읽지 못했어요', err);
    }
  }
  notify(title, unproven ? '일을 다 끝냈어요 (테스트로는 확인 못 했어요)' : '일을 다 끝냈어요');
}

// Only the latest requested record may take over the detail view.
let runViewRequest = 0;

/**
 * The list and quota refetches socket events ask for, one per burst (M60).
 * Assigned right after the store exists — they write into it.
 */
let refetchTasks: Coalesced;
let refetchQuota: Coalesced;
/** Tests only: drop follow-up fetches still waiting for their turn. */
export function cancelPendingRefetches(): void {
  refetchTasks.cancel();
  refetchQuota.cancel();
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
  cancelRequested: new Set(),
  hydrated: false,
  studyTick: 0,
  backlogTick: 0,
  queuedTick: 0,
  finishedTick: 0,
  resyncTick: 0,
  blockedTaskIds: new Set(),
  runBriefs: {},
  questions: [],
  askLog: loadAskLog(),
  askDraft: null,

  appendAsk: (entry: AskEntry) =>
    set((st) => {
      const askLog = [...st.askLog, entry];
      saveAskLog(askLog);
      return { askLog };
    }),

  resolveAsk: (id: string, text: string, actions?: AssistantAction[]) =>
    set((st) => {
      const askLog = st.askLog.map((e) =>
        e.id === id ? { ...e, text, actions, pending: false } : e,
      );
      saveAskLog(askLog);
      return { askLog };
    }),

  asking: false,

  sendAsk: async (message: string) => {
    const msg = message.trim();
    // One question at a time. Without this the briefing's rows are three
    // clicks away from three model calls the owner did not mean to spend.
    if (!msg || get().asking) return;

    const appendAsk = get().appendAsk;
    // The thread the model sees is what was already answered — the turn being
    // asked is passed separately, so it can't appear twice.
    const history: AskTurn[] = get()
      .askLog.filter((e) => !e.pending)
      .map((e) => ({ role: e.role, text: e.text }));

    appendAsk({ id: crypto.randomUUID(), at: new Date().toISOString(), role: 'you', text: msg });
    set({ asking: true });

    const placeholderId = crypto.randomUUID();
    appendAsk({
      id: placeholderId,
      at: new Date().toISOString(),
      role: 'assistant',
      text: '생각하는 중…',
      pending: true,
    });

    try {
      const reply = await askAssistant(msg, history);
      get().resolveAsk(placeholderId, reply.text, reply.actions);
    } catch (err) {
      get().resolveAsk(
        placeholderId,
        friendlyError(err, '답을 가져오지 못했어요. 잠시 뒤에 다시 물어봐 주세요.'),
      );
    } finally {
      set({ asking: false });
    }
  },

  setAskDraft: (askDraft: string | null) => set({ askDraft }),

  taskDraft: null,
  setTaskDraft: (taskDraft: string | null) => set({ taskDraft }),
  folderFilter: null,
  setFolderFilter: (folderFilter: string | null) => set({ folderFilter }),

  loadPresets: async () => {
    const presets = await getPresets();
    set({ presets });
  },

  loadTasks: async () => {
    setTasksIfChanged(set, await getTasks());
  },

  loadQuota: async () => {
    set(quotaPatch(await getQuota()));
  },

  loadQuestions: async () => {
    set({ questions: await getOpenQuestions() });
  },

  dropQuestion: (id: string) => {
    if (get().questions.some((q) => q.id === id)) set({ questions: get().questions.filter((q) => q.id !== id) });
  },

  viewedRunId: null,

  viewRun: async (runId: string) => {
    const request = ++runViewRequest;
    try {
      const [run, artifacts] = await Promise.all([getRun(runId), getArtifacts(runId)]);
      if (!run || request !== runViewRequest) return;
      const planned = await plannedStagesFor(run, get().presets);
      if (request !== runViewRequest) return;
      set({
        currentRun: toCurrentRun(run),
        stages: stagesForRun(run, artifacts, get().presets, planned),
        artifacts,
        selectedArtifactId: null,
        viewedRunId: runId,
        haltReason: null,
        // An old record must not inherit the live feed or another record's selection.
        activityLog: [],
      });
    } catch (err) {
      if (request !== runViewRequest) return;
      throw err;
    }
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
    const initialViewRequest = runViewRequest;
    // `hydrated` gates the loading placeholders, so it has to flip even when
    // this throws (server down) — otherwise a failed first fetch leaves the
    // dashboard shimmering forever instead of showing its real empty state.
    let firstBatchDone = false;
    try {
      const [presets, taskList, quota] = await Promise.all([getPresets(), getTasks(), getQuota()]);
      const tasks = taskList.tasks;
      set({
        presets,
        tasks,
        blockedTaskIds: new Set(taskList.blockedTaskIds),
        runBriefs: taskList.runs,
        ...quotaPatch(quota),
        hydrated: true,
      });
      firstBatchDone = true;
      // Apart from the batch above: a server from before M59 has no questions
      // route, and that must not take the whole dashboard down with it.
      get()
        .loadQuestions()
        .catch(() => {});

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
    const [artifacts, planned] = await Promise.all([getArtifacts(runId), plannedStagesFor(run, presets)]);
    const stages = stagesForRun(run, artifacts, presets, planned);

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
      seed.push(entry('😴', `쉬는 중 — ${timeKo(quota.sleepUntil)}에 일어나 이어서 해요`));
    } else if (run.status === 'running' && run.currentStage) {
      seed.push(entry('▶️', `${subject(run.currentStage)} 일하는 중이에요`));
    } else if (run.status === 'completed') {
      seed.push(
        active?.runId === run.id && active.status === 'needs-review'
          ? entry('👀', '지난 일은 확인할 게 남았어요')
          : entry('🎉', '지난 일을 끝냈어요'),
      );
    }
    if (initialViewRequest !== runViewRequest) return;
    set({
      currentRun: toCurrentRun(run),
      stages,
      artifacts,
      activityLog: seed,
    });
    } finally {
      // Covers the throwing path; a successful first batch already set it.
      if (!firstBatchDone) set({ hydrated: true });
    }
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

    // M12: the handful of events worth interrupting the owner for while
    // they're away from the tab — a run finishing (either way) and a halted
    // scheduler needing a human. Deliberately NOT reusing narrate()'s output
    // here: its task-completed case only produces a line for the successful
    // outcome (a failure already gets its own activity-log line from the
    // earlier run-completed event), but a failure is exactly the case a
    // notification matters most for — so this computes its own text instead
    // of inheriting that activity-log-specific gap.
    if (event.type === 'task-completed') {
      const task = get().tasks.find((t) => t.id === event.taskId);
      const title = task?.title || task?.prompt.slice(0, 30) || '나의 AI 개발팀';
      if (event.status === 'completed') void notifyDone(title, event.runId);
      else if (event.status === 'failed') notify(title, '일이 실패했어요 — 확인해 주세요');
      // 'cancelled' isn't notified — the owner just clicked cancel themselves.

      // M25: the assistant says something itself when work needs the owner,
      // instead of waiting to be asked. The briefing already greets on
      // arrival, but a task that dies at 3am while the tab sits open produced
      // nothing in the one place the owner is actually looking — the
      // conversation. Written from the event, with no model call: it costs
      // nothing, it works while the quota window is spent, and it cannot
      // invent a reason it doesn't have.
      if (event.status === 'failed' || event.status === 'needs-review') {
        get().appendAsk({
          id: crypto.randomUUID(),
          at: new Date().toISOString(),
          role: 'assistant',
          text:
            event.status === 'failed'
              ? `「${shortTask(title)}」가 멈췄어요. 왜 그런지 물어보시면 기록을 보고 알려드릴게요.`
              : `「${shortTask(title)}」는 다 만들었는데 확인할 게 남았어요. 무엇이 걸렸는지 물어보세요.`,
        });
      }
    } else if (event.type === 'auth-error') {
      notify('로그인이 풀렸어요', '다시 열쇠를 발급받아야 이어서 할 수 있어요');
    } else if (event.type === 'question-asked') {
      const task = get().tasks.find((t) => t.runId === event.question.runId);
      notify(task?.title || task?.prompt.slice(0, 30) || '나의 AI 개발팀', `팀이 질문했어요 — ${event.question.question}`);
    }

    switch (event.type) {
      case 'run-started': {
        runViewRequest += 1;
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
            createdAt: event.createdAt,
            updatedAt: new Date().toISOString(),
          },
          // Live work takes the view back from whatever old record was open.
          viewedRunId: null,
          stages:
            event.stages?.map((stage) => ({ stage, agent: stage, status: 'pending' as const })) ??
            stagesForPreset(get().presets, event.preset),
          artifacts: [],
          selectedArtifactId: null,
          haltReason: null,
        });
        // A run resuming after a rate limit starts with run-started too, but
        // its earlier hand-offs are already on record — they used to vanish
        // from the chat until the next stage finished. Fetch them back.
        getArtifacts(event.runId)
          .then((artifacts) => {
            if (get().currentRun?.id !== event.runId || artifacts.length === 0) return;
            const done = new Set(artifacts.map((a) => a.producedBy));
            set((st) => ({
              artifacts,
              stages: st.stages.map((s) => (s.status === 'pending' && done.has(s.stage) ? { ...s, status: 'done' } : s)),
            }));
          })
          .catch(() => {});
        break;
      }

      // M12: with several workspaces now able to run at once, a sibling run's
      // stage/artifact events arrive on the same WS stream as the one the
      // office view is currently showing. Without this guard they'd land in
      // `stages`/`artifacts` regardless of whose run they belong to,
      // silently mixing two runs' stage lists together. Ignoring events for
      // any run other than `currentRun` keeps the single-run detail view
      // internally consistent; the task queue (always per-task, unaffected
      // by this) remains the accurate source for what every workspace is
      // actually doing.
      case 'stage-started': {
        useJourneyStore.getState().bump({ runId: event.runId });
        // The queue shows who is on every running task, not only the one the
        // office is following — keep that line current without a refetch.
        const brief = get().runBriefs[event.runId];
        if (brief) set({ runBriefs: { ...get().runBriefs, [event.runId]: { ...brief, currentStage: event.stage } } });
        if (get().currentRun?.id !== event.runId) break;
        set({ stages: upsertStage(get().stages, event.stage, event.agent, 'running') });
        break;
      }

      case 'stage-completed': {
        useJourneyStore.getState().bump({ runId: event.runId });
        if (get().currentRun?.id !== event.runId) break;
        const status: StageUiStatus = event.status === 'completed' ? 'done' : 'failed';
        set({ stages: upsertStage(get().stages, event.stage, event.agent, status) });
        break;
      }

      case 'artifact-created': {
        const runId = get().currentRun?.id;
        if (runId && runId === event.runId) {
          getArtifacts(runId)
            .then((artifacts) => {
              if (get().currentRun?.id === runId) set({ artifacts });
            })
            .catch(() => {
              // Non-fatal: the artifact list will just be stale until the next successful refetch.
            });
        }
        break;
      }

      case 'budget-updated': {
        const run = get().currentRun;
        if (run && run.id === event.runId) {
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
          set({ currentRun: { ...run, status: event.status, updatedAt: event.completedAt } });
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

      // M7 task-queue events don't carry the full Task row, so the list is
      // refetched — since M60 after first applying what the event does say
      // (status, run) to the row, and once per burst of events.
      case 'task-queued':
      case 'task-updated':
      case 'task-started':
      case 'task-completed': {
        useJourneyStore.getState().bump({ taskId: event.taskId, runId: 'runId' in event ? event.runId : null });
        // Any real status change resolves the "취소하는 중" state, whatever
        // it resolved to (cancelled, or the pipeline finished the stage it
        // was mid-flight on before the interrupt landed and the task carries
        // on — either is a real answer, not a limbo state).
        if (get().cancelRequested.has(event.taskId)) {
          const next = new Set(get().cancelRequested);
          next.delete(event.taskId);
          set({ cancelRequested: next });
        }
        const patched = patchTaskFromEvent(get().tasks, event);
        if (patched !== get().tasks) set({ tasks: patched });
        if (event.type === 'task-queued') set((st) => ({ queuedTick: st.queuedTick + 1 }));
        if (event.type === 'task-completed') set((st) => ({ finishedTick: st.finishedTick + 1 }));
        refetchTasks.request();
        break;
      }

      // M12: fired the instant a cancel request is accepted, before the
      // in-flight stage actually stops. Purely a UI signal — nothing here is
      // persisted, and it self-clears via the branch above once the task's
      // real status arrives.
      case 'studied': {
        set({ studyTick: get().studyTick + 1 });
        break;
      }

      // M59: the idle-time folder health check files what is broken while the
      // queue is empty — exactly when nothing else nudges the suggestions panel
      // to refetch — and closes its suggestions again (addedCount 0) once fixed.
      case 'backlog-updated': {
        set({ backlogTick: get().backlogTick + 1 });
        const text = backlogUpdateMessage(event.addedCount, event.source);
        if (text) {
          get().appendAsk({ id: crypto.randomUUID(), at: new Date().toISOString(), role: 'assistant', text });
        }
        break;
      }

      case 'task-cancel-requested': {
        set({ cancelRequested: new Set(get().cancelRequested).add(event.taskId) });
        break;
      }

      // M55: what an agent is touching right now, and a steer note reaching a
      // stage. Both belong to the journey view; nothing here is run state.
      case 'activity': {
        useJourneyStore.getState().pushActivity(event.entry);
        useStaffFeed.getState().push(event.entry);
        break;
      }

      case 'steer-consumed': {
        useJourneyStore.getState().markSteerConsumed(event);
        break;
      }

      // M59 질문 카드: a teammate asked, or the question was settled (answered,
      // gone on with the default, withdrawn). The open list is what 내 차례 and
      // the card read; the bump makes an open task refetch its record.
      case 'question-asked': {
        const rest = get().questions.filter((q) => q.id !== event.question.id);
        set({ questions: [...rest, event.question] });
        useJourneyStore.getState().bump({ runId: event.question.runId });
        break;
      }

      case 'question-resolved': {
        get().dropQuestion(event.question.id);
        useJourneyStore.getState().bump({ runId: event.question.runId });
        break;
      }

      // --- M8/M9 quota + sleep/wake events. None carry the full QuotaState,
      // so refetch the authoritative snapshot (same event -> REST refetch
      // pattern used above). ---
      //
      // quota-updated comes after nearly every stage just to move the usage
      // numbers (M60): only when it says the queue fell asleep, woke, or was
      // held back or let go can a task's status have moved along with it.
      case 'quota-updated': {
        const held = get().quota;
        const shifted =
          !held ||
          held.sleeping !== event.sleeping ||
          (event.usageGate !== undefined && gateKey(held.usageGate) !== gateKey(event.usageGate));
        refetchQuota.request();
        if (shifted) {
          useJourneyStore.getState().bump();
          refetchTasks.request();
        }
        break;
      }

      case 'quota-exhausted':
      case 'sleeping':
      case 'waking':
      case 'resumed': {
        refetchQuota.request();
        // A resume (after rest, or after the owner approved the plan) flips the task
        // back to running without a task-updated event: without this refetch the
        // list and the detail keep saying "쉬는 중" until the next stage ends.
        useJourneyStore.getState().bump();
        refetchTasks.request();
        break;
      }

      case 'auth-error': {
        set({ authErrorMessage: event.message });
        refetchQuota.request();
        break;
      }
    }
  },

  selectArtifact: (id: string | null) => set({ selectedArtifactId: id }),

  resync: async () => {
    set((st) => ({ resyncTick: st.resyncTick + 1 }));
    // Whatever is open reads its record again — its own events may be among the lost ones.
    useJourneyStore.getState().bump();
    refetchQuota.request();
    get()
      .loadQuestions()
      .catch(() => {});
    try {
      await get().loadTasks();
    } catch {
      return; // server still down; the next reconnect tries again
    }
    // The run the office and the team chat follow may have moved on (or started) unseen.
    const request = runViewRequest;
    const st = get();
    const live = st.tasks.find((t) => t.status === 'running') ?? st.tasks.find((t) => t.status === 'paused');
    const runId = st.viewedRunId ?? live?.runId ?? st.currentRun?.id ?? null;
    if (!runId) return;
    try {
      const run = await getRun(runId);
      if (!run || request !== runViewRequest) return;
      const [artifacts, planned] = await Promise.all([getArtifacts(runId), plannedStagesFor(run, get().presets)]);
      if (request !== runViewRequest) return;
      const same = get().currentRun?.id === runId;
      set({
        currentRun: toCurrentRun(run),
        stages: stagesForRun(run, artifacts, get().presets, planned),
        artifacts,
        ...(same ? {} : { selectedArtifactId: null, haltReason: null }),
      });
    } catch {
      /* the list is current; the office catches up on the next event */
    }
  },
}));

refetchTasks = coalesce(async (superseded) => {
  try {
    const result = await getTasks();
    // Already behind events that arrived meanwhile — the fetch right behind it says it better.
    if (!superseded()) setTasksIfChanged(useRunStore.setState, result);
  } catch {
    /* the next event, or the reconnect catch-up, tries again */
  }
}, () => refetchGapMs);

refetchQuota = coalesce(async () => {
  try {
    useRunStore.setState(quotaPatch(await getQuota()));
  } catch {
    /* same */
  }
}, () => refetchGapMs);

