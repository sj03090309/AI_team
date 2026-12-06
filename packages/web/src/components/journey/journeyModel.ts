import type {
  ActivityEntry,
  ActivityKind,
  Artifact,
  RollbackResult,
  StageRecord,
  SteerNote,
  Task,
  TaskStatus,
} from '@aiteam/shared';
import { roleKo } from '../../agents';
import { STATUS_LABEL } from '../taskQueue/taskQueueModel';

/**
 * Pure helpers for the journey view (M55): how a stage, an activity line, a
 * steer note or a moment reads on screen. No React in here, so it runs under
 * plain Node and the tests can pin the wording.
 */

/** How many activity lines the view keeps and draws. Older ones fall off the top. */
export const ACTIVITY_CAP = 500;

// --- time -----------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, '0');

function parse(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "21:41:30" in the viewer's own clock — the log's time column. */
export function clockSeconds(iso: string | null | undefined): string {
  const d = parse(iso);
  return d ? `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` : '--:--:--';
}

/** "21:41" — a stage's start and end. */
export function clockMinutes(iso: string | null | undefined): string {
  const d = parse(iso);
  return d ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : '--:--';
}

/** "3분 12초", "1시간 5분" — a length of time said the way a person would. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}초`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) {
    const seconds = total % 60;
    return seconds === 0 || minutes >= 10 ? `${minutes}분` : `${minutes}분 ${seconds}초`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}시간` : `${hours}시간 ${rest}분`;
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * "21:41 → 21:55 (14분)" for a finished stage, "21:41 → 지금" for the one
 * running, "—" for one that never started. An end on another day carries its
 * date, since a stage that slept through a usage limit can end the next morning.
 */
export function spanLabel(startedAt: string | null, endedAt: string | null, running: boolean): string {
  const start = parse(startedAt);
  if (!start) return '—';
  const from = clockMinutes(startedAt);
  const end = parse(endedAt);
  if (!end) return running ? `${from} → 지금` : `${from} →`;
  const to = sameDay(start, end) ? clockMinutes(endedAt) : `${end.getMonth() + 1}/${end.getDate()} ${clockMinutes(endedAt)}`;
  const length = end.getTime() - start.getTime();
  return length >= 1000 ? `${from} → ${to} (${formatDuration(length)})` : `${from} → ${to}`;
}

/** First seven characters of a commit id — what `git log --oneline` shows. */
export function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : '';
}

/** Last part of a folder path: "/Users/me/projects/app" → "app". */
export function folderName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

// --- stages ---------------------------------------------------------------

export interface GlyphView {
  glyph: string;
  /** The word that goes next to the glyph — colour is never the only signal. */
  label: string;
  color: string;
}

const STAGE_VIEW: Record<StageRecord['status'], GlyphView> = {
  completed: { glyph: '✓', label: '끝남', color: 'var(--ok)' },
  running: { glyph: '●', label: '하는 중', color: 'var(--accent)' },
  pending: { glyph: '○', label: '차례 기다림', color: 'var(--text-4)' },
  failed: { glyph: '✕', label: '실패', color: 'var(--danger)' },
  skipped: { glyph: '−', label: '건너뜀', color: 'var(--text-4)' },
};

export function stageView(status: StageRecord['status']): GlyphView {
  return STAGE_VIEW[status] ?? STAGE_VIEW.pending;
}

/** "서버 담당" for a stage name, preferring the role the stage record says it ran as. */
export function stageLabel(stage: string, stages?: readonly StageRecord[]): string {
  const record = stages?.find((s) => s.stage === stage);
  return roleKo(record?.role ?? stage);
}

// --- task header ----------------------------------------------------------

/** One glyph per task status, same marks the queue rows use. */
const TASK_GLYPH: Record<TaskStatus, string> = {
  pending: '·',
  running: '●',
  paused: '‖',
  completed: '✓',
  'needs-review': '!',
  failed: '✕',
  cancelled: '−',
};

/**
 * Glyph and Korean status for the header. A task held for plan approval is
 * `paused` in the data, but "쉬는 중" would be a lie: it is waiting on the
 * owner, not on a usage limit.
 */
export function taskStatusView(task: Pick<Task, 'status' | 'holdReason'>): { glyph: string; label: string } {
  if (task.status === 'paused' && task.holdReason === 'plan-approval') {
    return { glyph: '!', label: '계획 확인 기다리는 중' };
  }
  return { glyph: TASK_GLYPH[task.status], label: STATUS_LABEL[task.status] };
}

/** Statuses a steer note still has a next stage to reach. */
const STEERABLE: ReadonlySet<TaskStatus> = new Set(['pending', 'running', 'paused']);

export function canSteer(task: Pick<Task, 'status'>): boolean {
  return STEERABLE.has(task.status);
}

/** Statuses whose run is still going (or napping) and worth refreshing. */
export function isOngoing(status: TaskStatus): boolean {
  return status === 'running' || status === 'paused';
}

// --- activity -------------------------------------------------------------

export interface KindView {
  /** The word shown in the log line. */
  token: string;
  /** What it means, in plain Korean — for the legend and the hover text. */
  label: string;
  color: string;
}

const KIND_VIEW: Record<ActivityKind, KindView> = {
  read: { token: 'read', label: '읽었어요', color: 'var(--jarvis)' },
  edit: { token: 'edit', label: '고쳤어요', color: 'var(--accent)' },
  write: { token: 'write', label: '새로 만들었어요', color: 'var(--accent)' },
  run: { token: 'run', label: '실행했어요', color: 'var(--warn)' },
  search: { token: 'search', label: '찾아봤어요', color: 'var(--text-3)' },
  other: { token: 'other', label: '그 밖의 일', color: 'var(--text-3)' },
};

/** A kind the server adds later still renders — as itself, in the muted colour. */
export function kindView(kind: string): KindView {
  return KIND_VIEW[kind as ActivityKind] ?? { token: kind, label: kind, color: 'var(--text-3)' };
}

/** The kinds the legend lists, in reading order. */
export const LEGEND_KINDS: readonly ActivityKind[] = ['read', 'edit', 'write', 'run', 'search'];

export interface ActivityParts {
  time: string;
  role: string;
  kind: string;
  target: string;
}

export function activityParts(entry: ActivityEntry): ActivityParts {
  return {
    time: clockSeconds(entry.at),
    role: roleKo(entry.role),
    kind: kindView(entry.kind).token,
    target: entry.target,
  };
}

/** "21:41:30  서버 담당  edit  src/api/export.ts" — the whole line as plain text. */
export function activityLineText(entry: ActivityEntry): string {
  const p = activityParts(entry);
  return `${p.time}  ${p.role}  ${p.kind}  ${p.target}`;
}

/**
 * Adds one live entry to a list: ignored if already there (the same line can
 * arrive from both the first fetch and the socket), and only the newest `cap`
 * lines are kept.
 */
export function appendActivity(list: readonly ActivityEntry[], entry: ActivityEntry, cap = ACTIVITY_CAP): ActivityEntry[] {
  if (list.some((e) => e.id === entry.id)) return list as ActivityEntry[];
  const next = [...list, entry];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/**
 * The fetched history and the lines that arrived live, as one list: no
 * duplicates, oldest first (ids only ever grow), newest `cap` kept.
 */
export function mergeActivity(
  history: readonly ActivityEntry[],
  live: readonly ActivityEntry[],
  cap = ACTIVITY_CAP,
): ActivityEntry[] {
  const byId = new Map<number, ActivityEntry>();
  for (const e of history) byId.set(e.id, e);
  for (const e of live) byId.set(e.id, e);
  const all = [...byId.values()].sort((a, b) => a.id - b.id);
  return all.length > cap ? all.slice(all.length - cap) : all;
}

// --- steering -------------------------------------------------------------

export interface SteerView {
  delivered: boolean;
  /** "일하던 서버 담당에게 바로 전달됨" (M59), "다음 단계에 전달됨 · 서버 담당", or the wait line. */
  text: string;
}

/**
 * Where a note stands. `liveStage` is the stage the socket reported when it was
 * handed over — it can be ahead of the last fetch. `consumedLive`: it went
 * straight into a Claude stage that was already working (M59).
 */
export function steerView(note: SteerNote, stages?: readonly StageRecord[], liveStage?: string): SteerView {
  const stage = note.consumedStage ?? liveStage ?? null;
  if (stage && note.consumedLive) return { delivered: true, text: `일하던 ${stageLabel(stage, stages)}에게 바로 전달됨` };
  if (stage) return { delivered: true, text: `다음 단계에 전달됨 · ${stageLabel(stage, stages)}` };
  return { delivered: false, text: '아직 전달 전 · 다음 단계가 시작될 때 전달돼요' };
}

/** A new note first, or replaced in place if the same id comes back. Oldest first. */
export function upsertNote(notes: readonly SteerNote[], note: SteerNote): SteerNote[] {
  const rest = notes.filter((n) => n.id !== note.id);
  return [...rest, note].sort((a, b) => a.id - b.id);
}

// --- plan approval + conversation -----------------------------------------

/** The plan the owner is asked to approve: the newest 'plan' artifact (a revision adds a new one). */
export function pickPlanArtifact(artifacts: readonly Artifact[]): Artifact | undefined {
  return artifacts
    .filter((a) => a.type === 'plan')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

export function artifactSummary(artifact: Artifact): string {
  const summary = (artifact.payload as { summary?: unknown } | null)?.summary;
  return typeof summary === 'string' ? summary : '';
}

/** What each hand-off says it did — same wording as the team chat. */
export const ARTIFACT_VERB: Record<string, string> = {
  plan: '무엇을 만들지 정리했어요',
  design: '화면을 어떻게 만들지 그렸어요',
  diff: '실제로 만들었어요',
  review: '만든 걸 검토했어요',
  'security-review': '뚫릴 곳이 없는지 살펴봤어요',
  'ui-diff': '화면을 만들었어요',
  direction: '원하던 방향이 맞는지 봤어요',
  rework: '지적받은 곳을 고쳤어요',
  'test-result': '잘 되는지 하나씩 확인했어요',
  'test-fix': '깨진 테스트가 통과하도록 고쳤어요',
};

/** The run's hand-offs, oldest first. */
export function conversationOf(artifacts: readonly Artifact[]): Artifact[] {
  return [...artifacts].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** How many files a code hand-off touched, or 0 for a text one. */
export function filesChangedCount(artifact: Artifact): number {
  const files = (artifact.payload as { filesChanged?: unknown } | null)?.filesChanged;
  return Array.isArray(files) ? files.length : 0;
}

// --- rollback -------------------------------------------------------------

/** The line shown after a rollback worked. */
export function rollbackSummary(result: RollbackResult): string {
  if (result.reverted.length === 0) {
    return '되돌릴 변경이 없었어요. 이 단계 뒤로 바뀐 게 없어서 그대로 두었어요.';
  }
  const shas = result.reverted.map(shortSha).join(', ');
  return `되돌렸어요. 변경 ${result.reverted.length}개를 취소하는 기록을 새로 남겼어요 (${shas}). 지난 기록은 그대로예요.`;
}

// --- errors ---------------------------------------------------------------

/**
 * An error as the owner should read it. The API client's fallback messages end
 * in "(HTTP 500)" and a dropped connection arrives as English ("Failed to
 * fetch") — neither tells a non-developer what to do. A message the server
 * wrote in Korean passes through untouched.
 */
export function plainError(message: string | null | undefined): string {
  const text = (message ?? '').trim();
  if (!/[가-힣]/.test(text)) return '서버에 닿지 못했어요. 잠시 뒤 다시 눌러 주세요.';
  if (/\(HTTP \d+\)/.test(text)) return `${text.replace(/\s*\(HTTP \d+\)/, '')}. 잠시 뒤 다시 눌러 주세요.`;
  return text;
}
