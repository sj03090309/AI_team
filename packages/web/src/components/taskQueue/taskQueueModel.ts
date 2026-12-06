import type { Task, TaskEngine, TaskStatus } from '@aiteam/shared';
import type { EngineStatus, PlanPreview } from '../../api/client';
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
export const LAST_ENGINE_KEY = 'aiteam.engine.v2';

/** On-screen names for the two coding agents. */
export const ENGINE_LABEL: Record<TaskEngine, string> = {
  claude: 'Claude Code · Claude 로그인으로 사용',
  codex: 'Codex · ChatGPT 로그인으로 사용',
};

export function rememberedEngine(): TaskEngine {
  try {
    return localStorage.getItem(LAST_ENGINE_KEY) === 'claude' ? 'claude' : 'codex';
  } catch {
    return 'codex';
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

/** The rows the list shows for a filter chip + free-text search (title, prompt, folder). */
export function filterTasks(tasks: Task[], filter: TaskFilter, search: string): Task[] {
  const q = search.trim().toLowerCase();
  return tasks.filter((t) => {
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
  plan: PlanPreview | null;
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
