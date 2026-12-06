import { DEFAULT_TASK_ENGINE, needsLanding, type Task, type TaskEngine, type TaskPrecheck, type TaskPrecheckRequest, type TaskStatus } from '@aiteam/shared';
import type { EngineStatus } from '../../api/client';
import { roleKo, withParticle } from '../../agents';

/** Sentinel select value that reveals the manual path input. */
export const MANUAL = '__manual__';
/** Remembers the last picked folder so the next task defaults to it. */
export const LAST_WORKSPACE_KEY = 'aiteam.lastWorkspace';
/** Remembering a folder must never turn a successful queue request into a failure. */
export function rememberWorkspace(path: string): void {
  try {
    localStorage.setItem(LAST_WORKSPACE_KEY, path);
  } catch {
    // Storage may be full or disabled; the task is already queued on the server.
  }
}

/** v2 starts with Codex; choices made after this default change are remembered. */
// v3 (M59): the default became Claude; a choice remembered under the Codex default starts over.
export const LAST_ENGINE_KEY = 'aiteam.engine.v3';

/** On-screen names for the two coding agents. */
export const ENGINE_LABEL: Record<TaskEngine, string> = {
  claude: 'Claude Code · Claude 로그인으로 사용',
  codex: 'Codex · ChatGPT 로그인으로 사용',
};

export function rememberedEngine(): TaskEngine {
  try {
    const saved = localStorage.getItem(LAST_ENGINE_KEY);
    return saved === 'claude' || saved === 'codex' ? saved : DEFAULT_TASK_ENGINE;
  } catch {
    return DEFAULT_TASK_ENGINE;
  }
}

/** Status colours from the shared token set (see index.css). */
export const STATUS_TOKEN: Record<TaskStatus, { fg: string; bg: string }> = {
  pending: { fg: 'var(--text-3)', bg: 'var(--surface-2)' },
  running: { fg: 'var(--accent-hi)', bg: 'var(--accent-dim)' },
  paused: { fg: 'var(--warn)', bg: 'var(--warn-dim)' },
  completed: { fg: 'var(--ok)', bg: 'var(--ok-dim)' },
  // Amber, not green and not red: the work is done and committed, it just
  // hasn't been signed off.
  'needs-review': { fg: 'var(--warn)', bg: 'var(--warn-dim)' },
  failed: { fg: 'var(--danger)', bg: 'var(--danger-dim)' },
  cancelled: { fg: 'var(--text-3)', bg: 'var(--surface-2)' },
};

export const STATUS_LABEL: Record<TaskStatus, string> = {
  pending: '기다리는 중',
  running: '하는 중',
  paused: '쉬는 중',
  completed: '다 됐어요',
  'needs-review': '봐주세요',
  failed: '실패',
  cancelled: '취소함',
};

/**
 * Statuses whose recorded stop reason is still the current story. The reason
 * is cached per run, so once a task moves on (accepted, retried and finished)
 * the old "팀장이 수정을 요구했어요" must not hang under a 다 됐어요.
 */
export const STOPPED: ReadonlySet<TaskStatus> = new Set(['paused', 'failed', 'cancelled', 'needs-review']);

/** Statuses whose row can still be cancelled — a finished/failed/already-cancelled task has nothing left to stop. */
export const CANCELLABLE: ReadonlySet<TaskStatus> = new Set(['pending', 'running', 'paused']);

/**
 * Statuses that can be put back in the queue (M13). Not 'completed' — finished
 * work is extended with "여기에 더 만들기", not re-run.
 */
export const RETRYABLE: ReadonlySet<TaskStatus> = new Set(['failed', 'cancelled', 'needs-review']);

/**
 * Human names for pipeline presets. The raw select used to show "feature-dev"
 * with no label at all — it read as a dead button, when it actually decides
 * which team members handle the task. The flow text spells out the team in
 * the same plain names used everywhere else (see agents.ts).
 */
export const PRESET_KO: Record<string, { label: string; flow: string }> = {
  auto: { label: '알아서 정해주세요 (추천)', flow: '적어주신 내용을 보고 누가 맡을지 정해요' },
  'feature-dev': { label: '기능 만들기', flow: '기획자 → 서버 담당 → 테스트 담당 → 팀장' },
  'frontend-dev': { label: '화면 만들기', flow: '기획자 → 디자이너 → 화면 담당 → 팀장' },
  'build-fix': { label: '안 되는 것 고치기', flow: '기획자 → 환경 담당 → 팀장' },
};

/** Priority is a raw number in the DB; the form only offers "먼저" or 보통. */
export const URGENT_PRIORITY = 10;

/** Queue filter chips. */
export type TaskFilter = 'all' | 'active' | 'done' | 'stopped';

/**
 * "한 줄에 하나씩" — the prompt split into one task per non-empty line, with a
 * leading list bullet (-, *, ·) stripped.
 */
export function splitPromptLines(prompt: string): string[] {
  return prompt
    .split('\n')
    .map((l) => l.replace(/^\s*[-*·]\s*/, '').trim())
    .filter(Boolean);
}

/** Status buckets the filter chips map onto. */
export function taskBucket(status: TaskStatus): Exclude<TaskFilter, 'all'> {
  return status === 'completed'
    ? 'done'
    : status === 'failed' || status === 'cancelled' || status === 'needs-review'
      ? 'stopped'
      : 'active';
}

/**
 * The rows the list shows for a filter chip + free-text search (title, prompt,
 * folder), optionally narrowed to one folder picked in the folder tree (M54).
 */
export function filterTasks(
  tasks: Task[],
  filter: TaskFilter,
  search: string,
  folder: string | null = null,
): Task[] {
  const q = search.trim().toLowerCase();
  return tasks.filter((t) => {
    if (folder && t.workspacePath !== folder) return false;
    const bucket = taskBucket(t.status);
    if (filter !== 'all' && filter !== bucket) return false;
    if (!q) return true;
    return (
      (t.title ?? '').toLowerCase().includes(q) ||
      t.prompt.toLowerCase().includes(q) ||
      t.workspacePath.toLowerCase().includes(q)
    );
  });
}

/**
 * The newest task in each workspace folder.
 *
 * "여기에 더 만들기" used to sit on every completed task, which quietly
 * produced wrong work: follow-ups all share one folder, so adding a feature
 * onto the FIRST task in a chain hands the agents that task's old context
 * even though later tasks have since rewritten the same files. Only the most
 * recent result actually describes what is on disk now, so only it offers
 * the button. `position` is the insertion counter, so the highest wins.
 */
export function latestTaskPerWorkspace(tasks: Task[]): Set<string> {
  const newest = new Map<string, { id: string; position: number }>();
  for (const t of tasks) {
    const seen = newest.get(t.workspacePath);
    if (!seen || t.position > seen.position) {
      newest.set(t.workspacePath, { id: t.id, position: t.position });
    }
  }
  return new Set([...newest.values()].map((v) => v.id));
}

/**
 * Whether a follow-up may be queued on `taskId` right now: it must exist, be
 * completed, and still be the newest task in its folder.
 */
export function canFollowUp(tasks: Task[], taskId: string): boolean {
  const parent = tasks.find((task) => task.id === taskId);
  return !(
    !parent || parent.status !== 'completed' ||
    tasks.some((task) => task.workspacePath === parent.workspacePath && task.position > parent.position)
  );
}

/** The one-line "who will work on this" hint under the prompt box. */
export function planHint(input: {
  splitLines: boolean;
  lineCount: number;
  preset: string;
  plan: Pick<TaskPrecheck, 'stages'> | null;
  engine: TaskEngine;
}): string {
  const { splitLines, lineCount, preset, plan, engine } = input;
  return splitLines
    ? `줄마다 하나씩, ${lineCount}개의 일로 나눠서 맡길게요.`
    : preset !== 'auto'
      ? `${PRESET_KO[preset]?.flow ?? ''} 순서로 일해요.`
      : plan
        ? `${
            plan.stages.length === 1
              ? `${withParticle(roleKo(plan.stages[0]), '이', '가')} 맡을 것 같아요`
              : `${plan.stages.map((s) => roleKo(s)).join(' → ')} 순서로 일할 것 같아요`
          } (${engine === 'codex' ? 'Codex' : 'Claude Code'}로).`
        : '적어주시면 누가 맡을지 여기서 알려드려요.';
}

/**
 * The submit-time check's input as one string (M59): a result is only trusted
 * for exactly the card it was asked about, so a warning shown for an older
 * wording never stands in for the text being handed over now.
 */
export function precheckKey(input: TaskPrecheckRequest): string {
  return JSON.stringify([
    input.prompt.trim(),
    input.preset ?? 'auto',
    input.planFirst === true,
    input.solo === true,
    input.workspacePath?.trim() ?? '',
    input.engine ?? '',
  ]);
}

/**
 * What 계획 먼저 확인 says under its switch — it reads differently when 혼자
 * 빠르게 is on too, because together they mean "plan, then one engineer".
 */
export function planFirstHint(solo: boolean): string {
  return solo
    ? '혼자 빠르게와 같이 켜면, 기획자가 계획만 먼저 보여드리고 괜찮다고 하시면 한 명이 바로 만들어요. 테스트·검토는 없어요.'
    : '팀이 계획부터 세워서 보여드려요. 괜찮다고 하시면 그때 만들기 시작해요.';
}

/**
 * M59-E: a new task works in its own workspace unless the owner turns it off,
 * so the folder they also work in by hand is never touched until they press
 * 내 폴더에 반영. Only the screen defaults to it — the API's own default stays
 * off for callers that never send the field.
 */
export const ISOLATED_BY_DEFAULT = true;

export const ISOLATED_LABEL = '따로 작업 공간에서 하기 (추천)';
export const ISOLATED_HINT =
  '작업 공간을 따로 만들어서 해요. 내 폴더는 그대로라서, 결과는 끝난 뒤 ‘내 폴더에 반영’을 눌러야 들어와요. 같은 저장소의 다른 일과 동시에 할 수도 있어요.';

/** What 혼자 빠르게 says next to its switch, or why it can't be used with this card. */
export function soloHint(preset: string): string {
  return preset !== 'auto'
    ? '직접 고른 팀 구성에는 쓰이지 않아요.'
    : '한 명만 바로 일해요. 기획·테스트·검토를 건너뛰어 빠르고 사용량이 적어요.';
}

/**
 * Why a new task can't be handed to the chosen engine yet, or null when it can.
 * Checked before queueing so a task never lands on an engine that isn't logged in.
 */
export function engineSubmitBlock(
  checking: boolean,
  status: EngineStatus | undefined,
  engineError: string | null,
): string | null {
  if (!checking && status?.ready) return null;
  return checking
    ? '선택한 AI의 로그인 상태를 확인하고 있어요. 잠시 뒤 다시 맡겨 주세요.'
    : engineError ?? status?.reason ?? '선택한 AI에 로그인한 뒤 상태를 다시 확인해 주세요.';
}

/** Whole minutes since `sinceIso`, never negative — the "N분째" on a running row. */
export function minutesSince(now: number, sinceIso: string): number {
  return Math.max(0, Math.floor((now - new Date(sinceIso).getTime()) / 60_000));
}

/** One line of the folder tree (M54): a workspace and what its tasks are doing. */
export interface FolderSummary {
  path: string;
  /** Last path segment — what the owner calls the project. */
  name: string;
  running: number;
  /** Waiting their turn, including ones held back by an earlier failure. */
  waiting: number;
  /** Of `waiting`, the ones held back because something earlier failed. */
  held: number;
  review: number;
  /** Failed — the run stopped on its own and holds the rest of the folder. */
  failed: number;
  done: number;
  /** What needs the owner here: review + failed. */
  needsMe: number;
  /** Most recent change, to order folders by activity. */
  lastAt: string;
}

/**
 * Per-folder counts for the folder tabs, busiest-for-the-owner first: folders
 * with something to act on, then ones with work moving, then by last change.
 * Cancelled tasks count toward nothing — the owner stopped them on purpose.
 *
 * With `runs` (M55) the counts follow the list's own 내 차례 group: a plan
 * waiting for approval and finished work still to land — a PR to merge, or
 * (M59-E) a separate workspace's result to bring into the folder — count as
 * `review` (what needs the owner) instead of waiting / done.
 */
export function folderSummaries(
  tasks: Task[],
  blockedTaskIds: ReadonlySet<string>,
  runs?: Record<string, { prNumber: number | null; prMergedAt: string | null }>,
): FolderSummary[] {
  const byPath = new Map<string, FolderSummary>();
  for (const t of tasks) {
    let f = byPath.get(t.workspacePath);
    if (!f) {
      f = {
        path: t.workspacePath,
        name: t.workspacePath.split('/').filter(Boolean).pop() ?? t.workspacePath,
        running: 0, waiting: 0, held: 0, review: 0, failed: 0, done: 0, needsMe: 0,
        lastAt: t.updatedAt,
      };
      byPath.set(t.workspacePath, f);
    }
    if (t.updatedAt > f.lastAt) f.lastAt = t.updatedAt;
    const run = runs && t.runId ? runs[t.runId] : undefined;
    if (t.status === 'running') f.running++;
    else if (t.status === 'paused' && t.holdReason === 'plan-approval' && runs) f.review++;
    else if (t.status === 'completed' && needsLanding(t, run, tasks)) f.review++;
    else if (t.status === 'pending' || t.status === 'paused') {
      f.waiting++;
      if (blockedTaskIds.has(t.id)) f.held++;
    } else if (t.status === 'needs-review') f.review++;
    else if (t.status === 'failed') f.failed++;
    else if (t.status === 'completed') f.done++;
  }
  for (const f of byPath.values()) f.needsMe = f.review + f.failed;
  return [...byPath.values()].sort(
    (a, b) =>
      Number(b.needsMe > 0) - Number(a.needsMe > 0) ||
      Number(b.running > 0) - Number(a.running > 0) ||
      (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0),
  );
}

/**
 * Where the j/k cursor goes next (M54). Nothing selected, or the selected row
 * gone from the list: j lands on the first row, k on the last. Stops at the
 * ends rather than wrapping — wrapping makes "how far down am I" unreadable.
 */
export function moveSelection(ids: readonly string[], current: string | null, dir: 1 | -1): string | null {
  if (ids.length === 0) return null;
  const i = current === null ? -1 : ids.indexOf(current);
  if (i === -1) return dir === 1 ? ids[0] : ids[ids.length - 1];
  return ids[Math.min(ids.length - 1, Math.max(0, i + dir))];
}
