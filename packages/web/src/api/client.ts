import type {
  ActivityEntry,
  Artifact,
  ArtifactType,
  Forecast,
  LocalMergePreview,
  LocalMergeResult,
  LocalSyncOutcome,
  OwnerQuestion,
  PhoneNotifyInfo,
  PhoneNotifySettings,
  PhoneNotifyTestResult,
  QuotaState,
  ReviewCommentsRequest,
  ReviewCommentsResponse,
  RollbackResult,
  Run,
  StageRecord,
  SteerNote,
  Task,
  TaskEngine,
  TaskPrecheck,
  TaskPrecheckRequest,
  TaskStatus,
  CaptureKind,
  PutWorkspaceSettingsBody,
  RunCapture,
  UsageYieldSettings,
  TestGateRecord,
  WorkspaceSettingsView,
} from '@aiteam/shared';
import type { CreateScheduleInput, ImageUpload, Schedule, UpdateScheduleInput } from '@aiteam/shared';

const API_BASE = '/api';

export interface PresetStageSummary {
  stage: string;
  consumes: ArtifactType[];
  produces: ArtifactType;
}

export interface PresetSummary {
  name: string;
  stages: PresetStageSummary[];
}

export interface StartRunInput {
  task: string;
  preset?: string;
  tokenBudget?: number;
}

export type StartRunResult =
  | { ok: true; runId: string }
  | { ok: false; status: number; conflict: boolean; error: string };

async function parseJsonSafe(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

/** POST /api/runs. Returns a discriminated result instead of throwing, so callers can branch on 409 specifically. */
export async function startRun(input: StartRunInput): Promise<StartRunResult> {
  const res = await fetch(`${API_BASE}/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  const body = (await parseJsonSafe(res)) as { runId?: string; error?: string } | undefined;

  if (res.status === 201 && body?.runId) {
    return { ok: true, runId: body.runId };
  }
  return {
    ok: false,
    status: res.status,
    conflict: res.status === 409,
    error: body?.error ?? `Failed to start run (HTTP ${res.status})`,
  };
}

/** GET /api/runs/:id. Returns undefined on 404 rather than throwing. */
export async function getRun(id: string): Promise<Run | undefined> {
  const res = await fetch(`${API_BASE}/runs/${id}`);
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`Failed to fetch run "${id}" (HTTP ${res.status})`);
  return (await res.json()) as Run;
}

/** GET /api/runs/:id/artifacts */
export async function getArtifacts(id: string): Promise<Artifact[]> {
  const res = await fetch(`${API_BASE}/runs/${id}/artifacts`);
  if (!res.ok) throw new Error(`Failed to fetch artifacts for run "${id}" (HTTP ${res.status})`);
  const body = (await res.json()) as { artifacts: Artifact[] };
  return body.artifacts;
}

/** GET /api/presets */
export async function getPresets(): Promise<PresetSummary[]> {
  const res = await fetch(`${API_BASE}/presets`);
  if (!res.ok) throw new Error(`Failed to fetch presets (HTTP ${res.status})`);
  const body = (await res.json()) as { presets: PresetSummary[] };
  return body.presets;
}

// --- M7 task queue ---

export interface CreateTaskInput {
  title?: string;
  prompt: string;
  preset?: string;
  workspacePath: string;
  priority?: number;
  /** Claude Code or Codex (M51). */
  engine?: TaskEngine;
  /** ④ Stop after the plan and wait for the owner's OK (M55). */
  planFirst?: boolean;
  /** ① Run in its own git worktree, beside other work in the same repo (M55). */
  isolated?: boolean;
  /** 혼자 빠르게 — one engineer, nothing else (M59). */
  solo?: boolean;
  /** 사진 첨부 (M59): up to five pictures, already shrunk in the browser. */
  images?: ImageUpload[];
}

async function parseErrorMessage(res: Response, fallback: string): Promise<string> {
  const body = (await parseJsonSafe(res)) as { error?: string } | undefined;
  return body?.error ?? fallback;
}

/** POST /api/tasks */
export async function createTask(input: CreateTaskInput): Promise<Task> {
  const res = await fetch(`${API_BASE}/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `Failed to create task (HTTP ${res.status})`));
  }
  return (await res.json()) as Task;
}

/** What the queue shows about a task's run — its PR and why it stopped (M47). */
export interface RunBrief {
  prNumber: number | null;
  prUrl: string | null;
  prMergedAt: string | null;
  lastPauseReason: string | null;
  /** Stage in progress, for a running task (M50). */
  currentStage: string | null;
}

export interface TaskListResult {
  tasks: Task[];
  /**
   * Ids the scheduler is holding back because something earlier in the same
   * folder failed (M17) — derived server-side, see db/tasks.listBlockedTaskIds.
   */
  blockedTaskIds: string[];
  /** Keyed by runId. Comes with the list so the queue needn't fetch each run. */
  runs: Record<string, RunBrief>;
}

/** GET /api/tasks — ordered by priority desc, then insertion order (same as the scheduler). */
export async function getTasks(): Promise<TaskListResult> {
  const res = await fetch(`${API_BASE}/tasks`);
  if (!res.ok) throw new Error(`Failed to fetch tasks (HTTP ${res.status})`);
  const body = (await res.json()) as {
    tasks: Task[];
    blockedTaskIds?: string[];
    runs?: Record<string, RunBrief>;
  };
  return { tasks: body.tasks, blockedTaskIds: body.blockedTaskIds ?? [], runs: body.runs ?? {} };
}

/**
 * POST /api/tasks/batch — one task per line, in order (M15). Lining up several
 * jobs before bed was the most repetitive thing in the UI when it had to be
 * done one submit at a time.
 */
export async function createTasksBatch(input: {
  prompts: string[];
  workspacePath: string;
  preset?: string;
  engine?: TaskEngine;
  planFirst?: boolean;
  isolated?: boolean;
  solo?: boolean;
}): Promise<Task[]> {
  const res = await fetch(`${API_BASE}/tasks/batch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `Failed to queue tasks (HTTP ${res.status})`));
  }
  return ((await res.json()) as { tasks: Task[] }).tasks;
}

export interface PatchTaskInput {
  title?: string;
  /** Server only accepts this while the task is still 'pending'. */
  prompt?: string;
  priority?: number;
  position?: number;
  status?: TaskStatus;
  /** Only while the task is still 'pending' (M55). */
  planFirst?: boolean;
  isolated?: boolean;
  /** Only while the task is still 'pending' (M59). */
  solo?: boolean;
}

/** PATCH /api/tasks/:id */
export async function patchTask(id: string, input: PatchTaskInput): Promise<Task> {
  const res = await fetch(`${API_BASE}/tasks/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `Failed to update task (HTTP ${res.status})`));
  }
  return (await res.json()) as Task;
}

/** DELETE /api/tasks/:id */
export async function removeTask(id: string): Promise<void> {
  const res = await fetch(`${API_BASE}/tasks/${id}`, { method: 'DELETE' });
  if (!res.ok && res.status !== 404) {
    throw new Error(await parseErrorMessage(res, `목록에서 지우지 못했어요 (HTTP ${res.status})`));
  }
}

/**
 * POST /api/tasks/:id/accept — "이대로 괜찮아요" on a 봐주세요 task (M46).
 * When the folder has a GitHub origin the server also opens the PR; a push
 * failure comes back as `publishError` without undoing the accept.
 */
export async function acceptTask(
  id: string,
): Promise<{ accepted: boolean; prUrl: string | null; publishError: string | null }> {
  const res = await fetch(`${API_BASE}/tasks/${id}/accept`, { method: 'POST' });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `받아들이지 못했어요 (HTTP ${res.status})`));
  }
  return (await res.json()) as { accepted: boolean; prUrl: string | null; publishError: string | null };
}

// --- submit-time check (M59) ---

/**
 * POST /api/tasks/precheck — who would work on this (the scheduler's own
 * planner, so it is the team that runs) and what the team can't do. Rules
 * only, no model call: cheap enough to ask on every pause in typing.
 */
export async function precheckTask(input: TaskPrecheckRequest): Promise<TaskPrecheck> {
  const res = await fetch(`${API_BASE}/tasks/precheck`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(await parseErrorMessage(res, `미리 점검하지 못했어요 (HTTP ${res.status})`));
  const body = (await res.json()) as TaskPrecheck;
  return { ...body, warnings: body.warnings ?? [] };
}

// --- workspace pick-list ---

export interface WorkspaceOption {
  path: string;
  name: string;
  /** "~/projects/app" — compact form for the list. */
  display: string;
}

export interface WorkspaceOptions {
  recent: WorkspaceOption[];
  discovered: WorkspaceOption[];
}

/** GET /api/workspaces — recently used paths + git repos found under home. */
export async function getWorkspaces(): Promise<WorkspaceOptions> {
  const res = await fetch(`${API_BASE}/workspaces`);
  if (!res.ok) throw new Error(`Failed to fetch workspaces (HTTP ${res.status})`);
  return (await res.json()) as WorkspaceOptions;
}

// --- M8/M9 quota ---

/** GET /api/quota — current rate-limit window + sleep state snapshot (and any login halt). */
export async function getQuota(): Promise<QuotaState> {
  const res = await fetch(`${API_BASE}/quota`);
  if (!res.ok) throw new Error(`Failed to fetch quota (HTTP ${res.status})`);
  return (await res.json()) as QuotaState;
}

export interface EngineStatus {
  ready: boolean;
  /** Why it can't take work, in plain Korean; null when ready. */
  reason: string | null;
}

/** GET /api/engines — which coding agents can take work right now (M51). */
export async function getEngines(refresh = false): Promise<Record<TaskEngine, EngineStatus>> {
  const res = await fetch(`${API_BASE}/engines${refresh ? '?refresh=1' : ''}`);
  if (!res.ok) throw new Error(`AI 로그인 상태를 확인하지 못했어요 (HTTP ${res.status})`);
  return (await res.json()) as Record<TaskEngine, EngineStatus>;
}

/** POST /api/scheduler/resume — re-read the login token from .env and start the queue again (M46). */
export async function resumeScheduler(): Promise<{ resumed: boolean; tokenReloaded: boolean }> {
  const res = await fetch(`${API_BASE}/scheduler/resume`, { method: 'POST' });
  if (!res.ok) throw new Error(await parseErrorMessage(res, `다시 시작하지 못했어요 (HTTP ${res.status})`));
  return (await res.json()) as { resumed: boolean; tokenReloaded: boolean };
}

// --- team learning (자가 성장) ---

export interface TeamLesson {
  text: string;
  /** Stage that recorded it most recently. */
  source: string;
  at: string;
  /** How many separate runs taught this same lesson. */
  hits: number;
  /** Stage names it applies to; empty = everyone. */
  roles: string[];
  workspacePath: string | null;
}

/** One conclusion a teammate reached about their own field (M16). */
export interface TrendNote {
  text: string;
  /** What the team decided to do about it — never a bare headline. */
  stance: 'adopt' | 'adapt' | 'avoid';
  reason: string;
}

export interface RoleTrends {
  role: string;
  notes: TrendNote[];
  studiedAt: string;
}

// --- 비서에게 묻기 (M19) ---

export interface AssistantAction {
  kind: 'queue' | 'retry' | 'cancel' | 'merge' | 'promote';
  workspacePath?: string;
  prompt?: string;
  taskId?: string;
  /** 'merge': the run holding the PR, resolved server-side. */
  runId?: string;
  /** 'promote': the filed suggestion to turn into a real task. */
  backlogItemId?: string;
  label: string;
  /**
   * What the button actually does, written by the server from real state (M21).
   * For 'queue' it is the verbatim instruction the team receives. Always shown
   * — a proposal you can't read before clicking is one you can only trust.
   */
  detail: string;
}

export interface AssistantReply {
  text: string;
  /** Proposals, not results — the owner clicks to actually run them. */
  actions: AssistantAction[];
  /** True when the answer came from stored state instead of a model call. */
  offline?: boolean;
}

export interface AskTurn {
  role: 'you' | 'assistant';
  text: string;
}

/** POST /api/ask — costs a small model call, so only on an explicit question. */
export async function askAssistant(message: string, history: AskTurn[]): Promise<AssistantReply> {
  const res = await fetch(`${API_BASE}/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message, history }),
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `Failed to ask (HTTP ${res.status})`));
  }
  return (await res.json()) as AssistantReply;
}

/** GET /api/trends — what each teammate concluded while idle, newest first. */
export async function getTrends(): Promise<RoleTrends[]> {
  const res = await fetch(`${API_BASE}/trends`);
  if (!res.ok) throw new Error(`Failed to fetch trends (HTTP ${res.status})`);
  return ((await res.json()) as { trends: RoleTrends[] }).trends;
}

/** GET /api/lessons — what the team has learned, most-repeated first. */
export async function getLessons(): Promise<TeamLesson[]> {
  const res = await fetch(`${API_BASE}/lessons`);
  if (!res.ok) throw new Error(`Failed to fetch lessons (HTTP ${res.status})`);
  return ((await res.json()) as { lessons: TeamLesson[] }).lessons;
}

/** The numbers beside 할 일 제안 / 팀이 배운 것 / 요즘 흐름 공부 — null where the server could not count (M60). */
export interface MoreCountsReply {
  backlog: number | null;
  lessons: number | null;
  study: number | null;
}

/** GET /api/counts — three numbers, instead of downloading three whole lists to count them. */
export async function getMoreCounts(): Promise<MoreCountsReply> {
  const res = await fetch(`${API_BASE}/counts`);
  if (!res.ok) throw new Error(`Failed to fetch counts (HTTP ${res.status})`);
  return (await res.json()) as MoreCountsReply;
}

// --- improvement backlog ---

export interface BacklogItem {
  id: string;
  title: string;
  detail: string;
  source: string;
  runId: string | null;
  workspacePath: string;
  status: 'open' | 'queued' | 'dismissed';
  taskId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** GET /api/backlog — improvement items the CEO/review flagged for later. */
export async function getBacklog(): Promise<BacklogItem[]> {
  const res = await fetch(`${API_BASE}/backlog`);
  if (!res.ok) throw new Error(`Failed to fetch backlog (HTTP ${res.status})`);
  return ((await res.json()) as { backlog: BacklogItem[] }).backlog;
}

/** POST /api/backlog/:id/queue — promote a suggestion into a real task. */
export async function queueBacklogItem(id: string): Promise<void> {
  const res = await fetch(`${API_BASE}/backlog/${id}/queue`, { method: 'POST' });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `Failed to queue item (HTTP ${res.status})`));
  }
}

export async function dismissBacklogItem(id: string): Promise<void> {
  const res = await fetch(`${API_BASE}/backlog/${id}/dismiss`, { method: 'POST' });
  if (!res.ok) throw new Error(`Failed to dismiss item (HTTP ${res.status})`);
}

/** POST /api/backlog/dismiss-all — turn down every open suggestion (optionally one source's). */
export async function dismissAllBacklog(source?: string): Promise<number> {
  const res = await fetch(`${API_BASE}/backlog/dismiss-all`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(source ? { source } : {}),
  });
  if (!res.ok) throw new Error(await parseErrorMessage(res, `정리하지 못했어요 (HTTP ${res.status})`));
  return ((await res.json()) as { dismissed: number }).dismissed;
}

/**
 * POST /api/tasks/:id/follow-up — queue a new feature on top of a finished
 * task's result. The server prepends the earlier request, the files it
 * produced, and the last review verdict, so the team extends the existing
 * work instead of starting over.
 */
export async function createFollowUp(
  taskId: string,
  prompt: string,
  /** M59: new pictures, and whether the earlier task's go along (the server's default: yes). */
  opts: { images?: ImageUpload[]; inheritImages?: boolean } = {},
): Promise<Task> {
  const res = await fetch(`${API_BASE}/tasks/${taskId}/follow-up`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt, ...opts }),
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `Failed to create follow-up (HTTP ${res.status})`));
  }
  return (await res.json()) as Task;
}

/**
 * POST /api/tasks/:id/review-comments — the owner's line comments on the
 * run's changed code, handed back as a follow-up task (M56-②). A 봐주세요
 * parent is marked completed on the way (`acceptedParent`).
 */
export async function sendReviewComments(taskId: string, input: ReviewCommentsRequest): Promise<ReviewCommentsResponse> {
  const res = await fetch(`${API_BASE}/tasks/${taskId}/review-comments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `코멘트를 보내지 못했어요 (HTTP ${res.status})`));
  }
  return (await res.json()) as ReviewCommentsResponse;
}

/**
 * POST /api/tasks/:id/cancel — stops a task (M12). For a queued/paused task
 * this is immediate; for a running one it interrupts the in-flight session if
 * one is currently registered and returns `requested: true` — the row's real
 * status arrives afterwards via the normal task-updated/task-completed
 * WebSocket event once the pipeline finishes unwinding.
 */
export async function cancelTask(taskId: string): Promise<{ cancelled: boolean; requested?: boolean }> {
  const res = await fetch(`${API_BASE}/tasks/${taskId}/cancel`, { method: 'POST' });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `Failed to cancel task (HTTP ${res.status})`));
  }
  return (await res.json()) as { cancelled: boolean; requested?: boolean };
}

/**
 * POST /api/tasks/:id/retry — puts a failed/cancelled task back in the queue
 * (M13). Resumes the existing run where it stopped rather than starting over,
 * so stages that already succeeded are not paid for twice.
 */
export async function retryTask(taskId: string): Promise<{ retrying: boolean; resumedRunId: string | null }> {
  const res = await fetch(`${API_BASE}/tasks/${taskId}/retry`, { method: 'POST' });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `Failed to retry task (HTTP ${res.status})`));
  }
  return (await res.json()) as { retrying: boolean; resumedRunId: string | null };
}

// --- destructive: workspace deletion ---

export interface DeleteInfo {
  workspacePath: string;
  folderName: string;
  /** null = deletable; otherwise why it is refused outright. */
  blockedReason: string | null;
  /** Every task that loses its result — follow-ups share their parent's folder. */
  affectedTasks: { id: string; title: string; status: string }[];
  githubUrl: string | null;
}

/** GET /api/tasks/:id/delete-info — what deleting this workspace would destroy. */
export async function getDeleteInfo(taskId: string): Promise<DeleteInfo> {
  const res = await fetch(`${API_BASE}/tasks/${taskId}/delete-info`);
  if (!res.ok) throw new Error(`Failed to fetch delete info (HTTP ${res.status})`);
  return (await res.json()) as DeleteInfo;
}

/** POST /api/tasks/:id/delete-workspace — move it to the Trash. `confirm` must be the folder name. */
export async function deleteWorkspace(taskId: string, confirm: string): Promise<void> {
  const res = await fetch(`${API_BASE}/tasks/${taskId}/delete-workspace`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm }),
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `Failed to delete workspace (HTTP ${res.status})`));
  }
}

// --- GitHub PR: 자동 생성된 PR을 한 번에 머지 ---

/**
 * POST /api/runs/:id/merge — PR 머지 (원클릭 "반영하기"). 머지 커밋 우선, 저장소가 막으면 다른 방식.
 * `localSync` (M59-E): whether the owner's own folder was brought up to date afterwards.
 */
export async function mergeRunPr(runId: string): Promise<{ localSync: LocalSyncOutcome | null }> {
  const res = await fetch(`${API_BASE}/runs/${runId}/merge`, { method: 'POST' });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `머지 실패 (HTTP ${res.status})`));
  }
  const body = (await parseJsonSafe(res)) as { localSync?: LocalSyncOutcome } | undefined;
  return { localSync: body?.localSync ?? null };
}

// --- M59-E: 내 폴더에 반영 — a separate workspace's result into the owner's folder, no GitHub ---

/** GET /api/tasks/:id/local-merge — what pressing 내 폴더에 반영 would do, before it is done. */
export async function getLocalMergePreview(taskId: string): Promise<LocalMergePreview> {
  const res = await fetch(`${API_BASE}/tasks/${taskId}/local-merge`);
  if (!res.ok) throw new Error(await parseErrorMessage(res, `반영할 내용을 확인하지 못했어요 (HTTP ${res.status})`));
  return (await res.json()) as LocalMergePreview;
}

type LocalMergeRefusal = Extract<LocalMergeResult, { ok: false }>;
export type LocalMergeDone = Extract<LocalMergeResult, { ok: true }>;

/** A refused 내 폴더에 반영, with the files that were in the way (conflicts or unsaved changes). */
export class LocalMergeError extends Error {
  readonly reason: LocalMergeRefusal['reason'] | null;
  readonly conflictFiles: string[];
  readonly dirtyFiles: string[];
  constructor(message: string, body: Partial<LocalMergeRefusal> | undefined) {
    super(message);
    this.name = 'LocalMergeError';
    this.reason = body?.reason ?? null;
    this.conflictFiles = body?.conflictFiles ?? [];
    this.dirtyFiles = body?.dirtyFiles ?? [];
  }
}

/** POST /api/tasks/:id/local-merge — throws LocalMergeError when the folder or git said no. */
export async function mergeTaskLocally(taskId: string): Promise<LocalMergeDone> {
  const res = await fetch(`${API_BASE}/tasks/${taskId}/local-merge`, { method: 'POST' });
  const body = (await parseJsonSafe(res)) as (Partial<LocalMergeRefusal> & { error?: string }) | undefined;
  if (!res.ok) {
    throw new LocalMergeError(body?.message ?? body?.error ?? `반영하지 못했어요 (HTTP ${res.status})`, body);
  }
  return body as unknown as LocalMergeDone;
}

// --- M55: activity, steering, forecast, stages, plan approval, rollback ---

async function postJson<T>(path: string, body: unknown, fallback: string): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) throw new Error(await parseErrorMessage(res, `${fallback} (HTTP ${res.status})`));
  return (await res.json()) as T;
}

/** GET /api/runs/:id/activity — what the agents touched, oldest first. Empty for runs before M55. */
export async function getActivity(runId: string, limit = 200): Promise<ActivityEntry[]> {
  const res = await fetch(`${API_BASE}/runs/${runId}/activity?limit=${limit}`);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`작업 기록을 불러오지 못했어요 (HTTP ${res.status})`);
  return ((await res.json()) as { entries: ActivityEntry[] }).entries;
}

/** GET /api/runs/:id/steer */
export async function getSteerNotes(runId: string): Promise<SteerNote[]> {
  const res = await fetch(`${API_BASE}/runs/${runId}/steer`);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`끼어들기 메모를 불러오지 못했어요 (HTTP ${res.status})`);
  return ((await res.json()) as { notes: SteerNote[] }).notes;
}

/**
 * POST /api/runs/:id/steer — goes straight into a Claude stage that is running
 * (the note comes back already consumed, `consumedLive`), otherwise to the next
 * stage that starts.
 */
export function steerRun(runId: string, text: string): Promise<SteerNote> {
  return postJson<SteerNote>(`/runs/${runId}/steer`, { text }, '끼어들기를 보내지 못했어요');
}

// --- M59 질문 카드 ---

/** GET /api/questions — what teammates are waiting on the owner for right now, oldest first. */
export async function getOpenQuestions(): Promise<OwnerQuestion[]> {
  const res = await fetch(`${API_BASE}/questions`);
  if (!res.ok) throw new Error(`팀의 질문을 불러오지 못했어요 (HTTP ${res.status})`);
  return ((await res.json()) as { questions: OwnerQuestion[] }).questions;
}

/** GET /api/runs/:id/questions — everything a run asked: answered, gone on with the default (가정), or withdrawn. */
export async function getRunQuestions(runId: string): Promise<OwnerQuestion[]> {
  const res = await fetch(`${API_BASE}/runs/${runId}/questions`);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`팀이 물어본 것을 불러오지 못했어요 (HTTP ${res.status})`);
  return ((await res.json()) as { questions: OwnerQuestion[] }).questions;
}

/** POST /api/questions/:id/answer — 409 (with the reason in plain Korean) once the teammate stopped waiting. */
export function answerQuestion(questionId: string, answer: string): Promise<{ question: OwnerQuestion }> {
  return postJson(`/questions/${questionId}/answer`, { answer }, '답을 보내지 못했어요');
}

/** GET /api/forecast */
export async function getForecast(): Promise<Forecast> {
  const res = await fetch(`${API_BASE}/forecast`);
  if (!res.ok) throw new Error(`끝나는 시각을 계산하지 못했어요 (HTTP ${res.status})`);
  return (await res.json()) as Forecast;
}

/** GET /api/runs/:id/stages */
export async function getStages(runId: string): Promise<StageRecord[]> {
  const res = await fetch(`${API_BASE}/runs/${runId}/stages`);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`단계를 불러오지 못했어요 (HTTP ${res.status})`);
  return ((await res.json()) as { stages: StageRecord[] }).stages;
}

/** POST /api/runs/:id/rollback — reverts (never rewrites) the commits made after `toStage`. */
export function rollbackRun(runId: string, toStage: string): Promise<RollbackResult> {
  return postJson<RollbackResult>(`/runs/${runId}/rollback`, { toStage }, '되돌리지 못했어요');
}

/** POST /api/tasks/:id/approve-plan — the plan is fine, carry on (an optional note goes along as a steer note). */
export function approvePlan(taskId: string, note?: string): Promise<{ approved: boolean }> {
  return postJson(`/tasks/${taskId}/approve-plan`, note ? { note } : {}, '계획을 승인하지 못했어요');
}

/** POST /api/tasks/:id/revise-plan — redo the plan with this feedback, then wait again. */
export function revisePlan(taskId: string, feedback: string): Promise<{ revising: boolean }> {
  return postJson(`/tasks/${taskId}/revise-plan`, { feedback }, '계획 수정을 맡기지 못했어요');
}

// --- M56-⑪ 휴대폰 알림 (ntfy) ---

/** GET /api/phone-notify */
export async function getPhoneNotify(): Promise<PhoneNotifyInfo> {
  const res = await fetch(`${API_BASE}/phone-notify`);
  if (!res.ok) throw new Error(`휴대폰 알림 설정을 불러오지 못했어요 (HTTP ${res.status})`);
  return (await res.json()) as PhoneNotifyInfo;
}

/** PUT /api/phone-notify — the server validates and answers with the saved settings. */
export async function savePhoneNotify(settings: PhoneNotifySettings): Promise<PhoneNotifyInfo> {
  const res = await fetch(`${API_BASE}/phone-notify`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(settings),
  });
  if (!res.ok) throw new Error(await parseErrorMessage(res, `저장하지 못했어요 (HTTP ${res.status})`));
  return (await res.json()) as PhoneNotifyInfo;
}

/** POST /api/phone-notify/test — sends one push with the saved settings. */
export function testPhoneNotify(): Promise<PhoneNotifyTestResult> {
  return postJson<PhoneNotifyTestResult>('/phone-notify/test', {}, '시험 알림을 보내지 못했어요');
}

// --- M59 사용량 양보 ---

/** GET /api/usage-yield — the owner's hours and threshold. */
export async function getUsageYield(): Promise<UsageYieldSettings> {
  const res = await fetch(`${API_BASE}/usage-yield`);
  if (!res.ok) throw new Error(`내 몫 남기기 설정을 불러오지 못했어요 (HTTP ${res.status})`);
  return (await res.json()) as UsageYieldSettings;
}

/** PUT /api/usage-yield — the server validates and answers with what it saved. */
export async function saveUsageYield(settings: UsageYieldSettings): Promise<UsageYieldSettings> {
  const res = await fetch(`${API_BASE}/usage-yield`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(settings),
  });
  if (!res.ok) throw new Error(await parseErrorMessage(res, `저장하지 못했어요 (HTTP ${res.status})`));
  return (await res.json()) as UsageYieldSettings;
}

// --- M56-⑧ 반복·예약 작업 ---

/** GET /api/schedules — on ones first, soonest first. */
export async function getSchedules(): Promise<Schedule[]> {
  const res = await fetch(`${API_BASE}/schedules`);
  if (!res.ok) throw new Error(`예약 목록을 불러오지 못했어요 (HTTP ${res.status})`);
  return ((await res.json()) as { schedules: Schedule[] }).schedules;
}

/** POST /api/schedules — at the time, the server queues it like POST /api/tasks. */
export function createSchedule(input: CreateScheduleInput): Promise<Schedule> {
  return postJson<Schedule>('/schedules', input, '예약하지 못했어요');
}

/** PATCH /api/schedules/:id — edit, or 켜기/끄기 with `{ enabled }`. */
export async function patchSchedule(id: string, input: UpdateScheduleInput): Promise<Schedule> {
  const res = await fetch(`${API_BASE}/schedules/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(await parseErrorMessage(res, `예약을 바꾸지 못했어요 (HTTP ${res.status})`));
  return (await res.json()) as Schedule;
}

/** DELETE /api/schedules/:id */
export async function deleteSchedule(id: string): Promise<void> {
  const res = await fetch(`${API_BASE}/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(await parseErrorMessage(res, `예약을 지우지 못했어요 (HTTP ${res.status})`));
}

/** POST /api/schedules/:id/run-now — one extra run now; the regular time stays. */
export function runScheduleNow(id: string): Promise<{ task: Task; schedule: Schedule }> {
  return postJson(`/schedules/${encodeURIComponent(id)}/run-now`, {}, '지금 실행하지 못했어요');
}

// --- M56 ⑨ 폴더별 준비 설정 · ⑥ 실행 화면 전/후 캡처 ---

/** GET /api/workspace-settings?path=… */
export async function getWorkspaceSettings(path: string): Promise<WorkspaceSettingsView> {
  const res = await fetch(`${API_BASE}/workspace-settings?path=${encodeURIComponent(path)}`);
  if (!res.ok) throw new Error(await parseErrorMessage(res, `폴더 설정을 불러오지 못했어요 (HTTP ${res.status})`));
  return (await res.json()) as WorkspaceSettingsView;
}

/** PUT /api/workspace-settings — fields left out keep their saved value. */
export async function saveWorkspaceSettings(body: PutWorkspaceSettingsBody): Promise<WorkspaceSettingsView> {
  const res = await fetch(`${API_BASE}/workspace-settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await parseErrorMessage(res, `폴더 설정을 저장하지 못했어요 (HTTP ${res.status})`));
  return (await res.json()) as WorkspaceSettingsView;
}

/** GET /api/runs/:id/captures — before first; empty when the folder has no preview set. */
export async function getRunCaptures(runId: string): Promise<RunCapture[]> {
  const res = await fetch(`${API_BASE}/runs/${encodeURIComponent(runId)}/captures`);
  if (!res.ok) return [];
  return ((await res.json()) as { captures: RunCapture[] }).captures;
}

/** GET /api/runs/:id/test-gate — the server's own test runs for a run (M59), oldest first. [] when unavailable. */
export async function getTestGate(runId: string): Promise<TestGateRecord[]> {
  const res = await fetch(`${API_BASE}/runs/${encodeURIComponent(runId)}/test-gate`);
  if (!res.ok) return [];
  return ((await res.json()) as { records: TestGateRecord[] }).records;
}

/** The image address of one capture; `v` busts the browser cache when it is retaken. */
export function runCaptureUrl(runId: string, kind: CaptureKind, v?: string): string {
  const base = `${API_BASE}/runs/${encodeURIComponent(runId)}/captures/${kind}.png`;
  return v ? `${base}?v=${encodeURIComponent(v)}` : base;
}

/** The address of one picture attached to a task (M59). */
export function attachmentUrl(taskId: string, index: number): string {
  return `${API_BASE}/tasks/${encodeURIComponent(taskId)}/attachments/${index}`;
}
