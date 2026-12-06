import { awaitsLocalMerge, continuedOnBranch, needsLanding, reasonForDisplay, type Task } from '@aiteam/shared';
import type { RunBrief } from '../../api/client';
import { roleKo, withParticle } from '../../agents';

/*
 * The one-line list (M55): which of four groups a task belongs to, what its
 * one line of state says, and the order the rows come in. Pure — no React, no
 * clock, no network — so the grouping rules can be tested without a browser.
 */

export type GroupKey = 'mine' | 'run' | 'wait' | 'done';

/** What a row is, finer than its group: decides the glyph, the words and the order. */
export type RowKind =
  | 'question'
  | 'failed'
  | 'plan'
  | 'review'
  | 'merge'
  | 'running'
  | 'rest'
  | 'queued'
  | 'behind'
  | 'held'
  | 'merged'
  | 'done'
  | 'cancelled';

/** Colour role. Never the only signal — every row also carries a glyph and words. */
export type Tone = 'warn' | 'danger' | 'ok' | 'accent' | 'muted';

/** Where a running task is in its pipeline: stage n of m. */
export interface StageProgress {
  n: number;
  m: number;
}

export interface QueueContext {
  runs: Record<string, RunBrief>;
  /** Pending tasks held back because something earlier in their folder failed. */
  blockedIds: ReadonlySet<string>;
  /** Stage n/m per runId — only when the server could say (see stageProgress). */
  progress?: Record<string, StageProgress>;
  /** M59: runs whose teammate is waiting on the owner's answer to a question right now. */
  askingRunIds?: ReadonlySet<string>;
}

export interface QueueRow {
  task: Task;
  group: GroupKey;
  kind: RowKind;
  glyph: string;
  tone: Tone;
  /** The one line of state next to the title: "봐주세요", "대기 2번", "▰▰▱ 2/3 서버 담당". */
  state: string;
  /** The longer why, shown under the selected row. Null when the line already says it all. */
  note: string | null;
}

export const GROUPS: readonly { key: GroupKey; label: string; hint: string }[] = [
  { key: 'mine', label: '내 차례', hint: '사장님이 봐야 할 것만' },
  { key: 'run', label: '진행 중', hint: '' },
  { key: 'wait', label: '대기', hint: '순서가 오면 알아서 시작해요' },
  { key: 'done', label: '끝남', hint: '' },
];

/** How many finished rows show when 끝남 is opened — the rest are one search away. */
export const DONE_PREVIEW = 5;

/** The leading `n` filled cells of an `m`-cell bar: ▰▰▰▱▱▱. */
export function stageBar(n: number, m: number): string {
  const total = Math.max(0, Math.floor(m));
  const filled = Math.min(total, Math.max(0, Math.floor(n)));
  return '▰'.repeat(filled) + '▱'.repeat(total - filled);
}

/**
 * Stage n of m for a run, from its stage list and the stage in progress.
 * Skipped stages are not part of the walk, so they are not counted. Null when
 * the current stage is not in the list — better no bar than a wrong one.
 */
export function stageProgress(
  stages: readonly { stage: string; status: string }[],
  current: string | null | undefined,
): StageProgress | null {
  if (!current) return null;
  const walk = stages.filter((s) => s.status !== 'skipped').map((s) => s.stage);
  const i = walk.indexOf(current);
  return i === -1 ? null : { n: i + 1, m: walk.length };
}

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** `「제목」가` / `「제목」이` — the particle follows the title's last syllable, not the bracket. */
function quoted(text: string, withBatchim: string, withoutBatchim: string): string {
  return `「${text}」${withParticle(text, withBatchim, withoutBatchim).slice(text.length)}`;
}

function titleOf(task: Task): string {
  return task.title || task.prompt;
}

/** Which group a task sits in. `needsMerge`: finished, with a PR still waiting to be landed. */
function groupOf(task: Task, needsMerge: boolean): GroupKey {
  switch (task.status) {
    case 'failed':
    case 'needs-review':
      return 'mine';
    case 'paused':
      return task.holdReason === 'plan-approval' ? 'mine' : 'wait';
    case 'running':
      return 'run';
    case 'pending':
      return 'wait';
    case 'completed':
      return needsMerge ? 'mine' : 'done';
    case 'cancelled':
      return 'done';
  }
}

/**
 * Order inside a group: 내 차례 by how hard it blocks, 대기 by how it will start.
 * A question goes first: it is the only one on a clock — wait too long and
 * the team goes on with its own guess.
 */
const KIND_ORDER: Record<RowKind, number> = {
  question: -1,
  failed: 0,
  plan: 1,
  review: 2,
  merge: 3,
  running: 0,
  rest: 0,
  queued: 1,
  behind: 1,
  held: 2,
  merged: 0,
  done: 0,
  cancelled: 0,
};

/** Scheduler order: higher priority first, then insertion order. */
function queueOrder(a: Task, b: Task): number {
  return b.priority - a.priority || a.position - b.position;
}

/**
 * Every task as a row: its group, glyph, words and reason. Done over the whole
 * list on purpose — "대기 2번" and "끝나면 시작" only mean something against
 * everything else in the queue, so a folder filter is applied afterwards
 * (see groupRows), never before.
 */
export function classifyAll(tasks: readonly Task[], ctx: QueueContext): QueueRow[] {
  const runOf = (t: Task): RunBrief | undefined => (t.runId ? ctx.runs[t.runId] : undefined);

  const runningByFolder = new Map<string, Task>();
  for (const t of [...tasks].sort((a, b) => a.position - b.position)) {
    if (t.status === 'running' && !runningByFolder.has(t.workspacePath)) runningByFolder.set(t.workspacePath, t);
  }

  /** A task that goes first in its own worktree does not wait for the folder's running task. */
  const waitsFor = (t: Task): Task | undefined =>
    t.status === 'pending' && !ctx.blockedIds.has(t.id) && !t.isolated ? runningByFolder.get(t.workspacePath) : undefined;

  // "대기 n번": only counts tasks that would actually start next, in scheduler order.
  const rank = new Map<string, number>();
  [...tasks]
    .filter((t) => t.status === 'pending' && !ctx.blockedIds.has(t.id) && !waitsFor(t))
    .sort(queueOrder)
    .forEach((t, i) => rank.set(t.id, i + 1));

  const blockerOf = (t: Task): Task | undefined =>
    tasks
      .filter((o) => o.status === 'failed' && o.workspacePath === t.workspacePath && o.position < t.position)
      .sort((a, b) => b.position - a.position)[0];

  const heldBehind = (failed: Task): number =>
    tasks.filter(
      (o) => ctx.blockedIds.has(o.id) && o.workspacePath === failed.workspacePath && o.position > failed.position,
    ).length;

  const rows = tasks.map((task): QueueRow => {
    const run = runOf(task);
    const reason = reasonForDisplay(run?.lastPauseReason) || null;
    // A PR to merge, or (M59-E) a separate workspace's result still outside the owner's folder.
    const needsMerge = needsLanding(task, run, tasks);
    // A running task whose teammate asked the owner something is the owner's turn while the question is open.
    const asking = task.status === 'running' && task.runId !== null && (ctx.askingRunIds?.has(task.runId) ?? false);
    const group = asking ? 'mine' : groupOf(task, needsMerge);
    const row = (kind: RowKind, glyph: string, tone: Tone, state: string, note: string | null): QueueRow => ({
      task,
      group,
      kind,
      glyph,
      tone,
      state,
      note,
    });

    switch (task.status) {
      case 'failed': {
        const waiting = heldBehind(task);
        const tail = waiting > 0 ? `뒤에 ${waiting}개가 이 일을 기다려요.` : null;
        const why = reason ? (tail ? `${reason} —` : reason) : '멈춘 곳부터 다시 시도할 수 있어요.';
        return row('failed', '✕', 'danger', '멈춤', tail ? `${why} ${tail}` : why);
      }
      case 'needs-review':
        return row(
          'review',
          '!',
          'warn',
          '봐주세요',
          reason ?? '다 만들었는데 팀장이 고칠 점을 남겼어요. 괜찮으면 받아들이고, 아니면 다시 시도하세요.',
        );
      case 'paused':
        if (task.holdReason === 'plan-approval') {
          return row('plan', '!', 'warn', '계획 확인', '팀이 먼저 계획을 세웠어요. 읽어보고 시작해도 될지 알려 주세요.');
        }
        return row(
          'rest',
          '‖',
          'warn',
          '사용량이 풀리면 이어가요',
          reason ?? '사용량 한도에 걸려 쉬고 있어요. 풀리면 멈춘 곳부터 이어서 해요.',
        );
      case 'running': {
        if (asking) {
          return row(
            'question',
            '?',
            'warn',
            '질문 있어요',
            '팀이 질문했어요. 정해진 시간 안에 답이 없으면 팀이 고른 기본값으로 진행해요.',
          );
        }
        const stage = run?.currentStage ?? null;
        const p = task.runId ? ctx.progress?.[task.runId] : undefined;
        const role = stage ? roleKo(stage) : null;
        const state = !role
          ? '시작하는 중'
          : p
            ? `${stageBar(p.n, p.m)} ${p.n}/${p.m} ${role}`
            : `${role} 차례`;
        return row('running', '●', 'accent', state, null);
      }
      case 'pending': {
        if (ctx.blockedIds.has(task.id)) {
          const blocker = blockerOf(task);
          return row(
            'held',
            '‖',
            'warn',
            blocker ? `${quoted(clip(titleOf(blocker), 12), '이', '가')} 풀리면 이어가요` : '앞 작업이 풀리면 이어가요',
            blocker
              ? `같은 폴더의 ${quoted(clip(titleOf(blocker), 40), '이', '가')} 멈춰 있어요. 그 일을 다시 시도하거나 목록에서 지우면 이어서 진행돼요.`
              : '같은 폴더의 앞 작업이 멈춰 있어요. 그 일을 다시 시도하거나 목록에서 지우면 이어서 진행돼요.',
          );
        }
        const ahead = waitsFor(task);
        if (ahead) {
          return row('behind', '·', 'muted', `「${clip(titleOf(ahead), 12)}」 끝나면 시작`, null);
        }
        return row('queued', '·', 'muted', `대기 ${rank.get(task.id) ?? 1}번`, null);
      }
      case 'completed':
        if (needsMerge && awaitsLocalMerge(task, run, tasks)) {
          return row('merge', '↓', 'ok', '반영하면 끝', LOCAL_MERGE_NOTE);
        }
        if (needsMerge) {
          return row('merge', '↑', 'ok', '올리면 끝', '확인용 변경이 올라가 있어요. 이대로 반영하면 일이 끝나요.');
        }
        if (run?.prMergedAt) return row('merged', '✓', 'muted', '반영됨', null);
        // Its branch went on in a later task; that one's 내 폴더에 반영 brings this in too.
        return row('done', '✓', 'muted', '끝', continuedOnBranch(task, tasks) ? CARRIED_NOTE : null);
      case 'cancelled':
        return row('cancelled', '−', 'muted', '취소함', reason);
    }
  });

  return rows;
}

/** M59-E: finished in its own workspace, the owner's folder still as it was. */
export const LOCAL_MERGE_NOTE = '따로 작업 공간에서 끝냈어요. ‘내 폴더에 반영’을 눌러야 내 폴더에 들어와요.';
/** M59-E: the later task on the same branch carries this one's result in. */
export const CARRIED_NOTE = '이어서 시킨 작업을 반영하면 이 결과도 함께 들어와요.';

/** One group as the list draws it. */
export interface GroupView {
  key: GroupKey;
  label: string;
  hint: string;
  /** Every row in the group (after the folder filter) — what the header counts. */
  rows: QueueRow[];
  /** The rows actually drawn. 끝남 draws none while folded, five when open. */
  shown: QueueRow[];
  /** Finished rows beyond `shown`, for the "외 N개" line. */
  hiddenCount: number;
}

function compareRows(a: QueueRow, b: QueueRow): number {
  if (a.group === 'wait') {
    return KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || queueOrder(a.task, b.task);
  }
  if (a.group === 'mine') {
    return (
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.task.updatedAt < b.task.updatedAt ? 1 : a.task.updatedAt > b.task.updatedAt ? -1 : 0)
    );
  }
  // Newest first: what just happened is what you came to see.
  return a.task.updatedAt < b.task.updatedAt ? 1 : a.task.updatedAt > b.task.updatedAt ? -1 : 0;
}

/**
 * The four groups for the list: filtered to one folder (null = all), ordered,
 * empty groups left out. 끝남 is folded to its header unless `doneOpen`.
 */
export function groupRows(rows: readonly QueueRow[], folder: string | null, doneOpen: boolean): GroupView[] {
  const views: GroupView[] = [];
  for (const g of GROUPS) {
    const inGroup = rows
      .filter((r) => r.group === g.key && (!folder || r.task.workspacePath === folder))
      .sort(compareRows);
    if (inGroup.length === 0) continue;
    const shown = g.key === 'done' ? (doneOpen ? inGroup.slice(0, DONE_PREVIEW) : []) : inGroup;
    views.push({
      key: g.key,
      label: g.label,
      hint: g.hint,
      rows: inGroup,
      shown,
      hiddenCount: g.key === 'done' && doneOpen ? inGroup.length - shown.length : 0,
    });
  }
  return views;
}

/** The rows in the order they are drawn — what j/k walks over. */
export function visibleRows(groups: readonly GroupView[]): QueueRow[] {
  return groups.flatMap((g) => g.shown);
}

/** Rows per group over the whole list — the numbers the status line shows. */
export function groupCounts(rows: readonly QueueRow[]): Record<GroupKey, number> {
  const counts: Record<GroupKey, number> = { mine: 0, run: 0, wait: 0, done: 0 };
  for (const r of rows) counts[r.group] += 1;
  return counts;
}

/** The kinds "전부 다시 시도" covers: stopped work that can be put back in the queue. */
export function retryableIds(group: GroupView): string[] {
  return group.rows.filter((r) => r.kind === 'failed' || r.kind === 'review').map((r) => r.task.id);
}

/** "방금 시작" / "18분째" — minutes, or hours once it passes the hour. "0분째" reads like a stall. */
export function elapsedLabel(minutes: number): string {
  if (minutes < 1) return '방금 시작';
  return minutes < 60 ? `${minutes}분째` : `${Math.floor(minutes / 60)}시간째`;
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** "방금" / "12분 전" / "2시간 전" / "어제" / "10/13" — when something last changed. */
export function ageLabel(iso: string, now: number): string {
  const then = new Date(iso);
  const diff = now - then.getTime();
  if (Number.isNaN(diff)) return '';
  if (diff < 60_000) return '방금';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}분 전`;
  if (diff < 86_400_000 && sameDay(then, new Date(now))) return `${Math.floor(diff / 3_600_000)}시간 전`;
  const today = new Date(now);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (sameDay(then, yesterday)) return '어제';
  const md = `${then.getMonth() + 1}/${then.getDate()}`;
  return then.getFullYear() === today.getFullYear() ? md : `${String(then.getFullYear()).slice(2)}/${md}`;
}

/** The time column: how long a running task has gone, when the others last changed; blank while waiting. */
export function timeText(row: QueueRow, now: number): string {
  const { task } = row;
  if (row.group === 'run') {
    return elapsedLabel(Math.max(0, Math.floor((now - new Date(task.updatedAt).getTime()) / 60_000)));
  }
  if (row.group === 'wait') return '';
  return ageLabel(task.updatedAt, now);
}

/** What a folder tab shows for one folder: glyph + count, with the words in the tooltip. */
export interface FolderMark {
  text: string;
  tone: 'warn' | 'danger' | 'accent' | 'ok' | 'muted';
  title: string;
}

export function folderMarks(f: {
  review: number;
  failed: number;
  running: number;
  held: number;
  waiting: number;
  done: number;
}): FolderMark[] {
  const marks: FolderMark[] = [];
  if (f.review) marks.push({ text: `!${f.review}`, tone: 'warn', title: `내 차례 ${f.review}` });
  if (f.failed) marks.push({ text: `✕${f.failed}`, tone: 'danger', title: `멈춤 ${f.failed}` });
  if (f.running) marks.push({ text: `●${f.running}`, tone: 'accent', title: `진행 중 ${f.running}` });
  if (f.held) marks.push({ text: `‖${f.held}`, tone: 'warn', title: `앞 작업 때문에 보류 ${f.held}` });
  if (f.waiting - f.held > 0) {
    marks.push({ text: `·${f.waiting - f.held}`, tone: 'muted', title: `대기 ${f.waiting - f.held}` });
  }
  if (marks.length === 0 && f.done) marks.push({ text: '✓', tone: 'ok', title: `끝낸 일 ${f.done}` });
  return marks;
}

/**
 * Tab labels for folders. The last path segment is what the owner calls a
 * project; two folders that share it get their parent in front so the tabs
 * never read the same.
 */
export function folderLabels(paths: readonly string[]): Map<string, string> {
  const segs = (p: string) => p.split('/').filter(Boolean);
  const last = (p: string) => segs(p).pop() ?? p;
  const counts = new Map<string, number>();
  for (const p of paths) counts.set(last(p), (counts.get(last(p)) ?? 0) + 1);
  const out = new Map<string, string>();
  for (const p of paths) {
    const parts = segs(p);
    const name = last(p);
    out.set(p, (counts.get(name) ?? 0) > 1 && parts.length > 1 ? `${parts[parts.length - 2]}/${name}` : name);
  }
  return out;
}
