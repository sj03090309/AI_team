import type { ActivityEntry, OwnerQuestion, QuotaState, Task } from '@aiteam/shared';
import type { RunBrief } from '../../../api/client';
import { jobKo, ROSTER, roleKo } from '../../../agents';
import { clock } from '../../../quotaWindow';
import { kindView } from '../../journey/journeyModel';
import { elapsedLabel } from '../../taskQueue/queueGroups';

/*
 * 직원 현황 (M58): who is doing what right now, worked out from the task list.
 * Pure — no React, no clock of its own — so the wording can be pinned by tests.
 *
 * A stage name is an agent's name (feature-dev runs pm → backend → qa →
 * techlead), so a running task's `currentStage` says which teammate is on it
 * without asking anyone else.
 */

export type StaffState = 'working' | 'waiting' | 'done';

export interface StaffCard {
  /** One card per task and state — the same teammate on two tasks is two cards. */
  key: string;
  /** The teammate's id in the roster ("backend"); unknown stage names pass through. */
  role: string;
  /** "서버 담당" */
  name: string;
  /** The avatar letter: the first syllable of the name. */
  initial: string;
  state: StaffState;
  /** "일하는 중 · 12분째" / "내 확인을 기다림" / "질문에 답을 기다려요" / "방금 끝냄" — the words carry the state, colour only backs them. */
  status: string;
  taskId: string;
  /** The task as the owner knows it: its title, or the start of its request. */
  title: string;
  /** A third line: the newest thing touched, what this teammate does, or why it waits. Null when there is nothing to add. */
  line: string | null;
}

export interface IdleMember {
  role: string;
  name: string;
}

export interface StaffView {
  /** At most `cap` cards: working first, then waiting for the owner, then just finished. */
  cards: StaffCard[];
  /** Cards left out by the cap — "외 N명". */
  hidden: number;
  /** Teammates with no card at all. */
  idle: IdleMember[];
  /** Why nobody is working, when the usage limit is the reason. */
  sleepNote: string | null;
}

export interface StaffInput {
  tasks: readonly Task[];
  runBriefs: Readonly<Record<string, RunBrief>>;
  /** The newest activity per run — see store/staffFeedStore. */
  latestByRun: Readonly<Record<string, ActivityEntry>>;
  quota: Pick<QuotaState, 'sleeping' | 'sleepUntil' | 'codex'> | null;
  now: number;
  /** M59: questions a teammate is waiting on the owner for (store `questions`). */
  questions?: readonly Pick<OwnerQuestion, 'runId' | 'role' | 'question'>[];
}

/** How long a finished task's last teammate stays on the board as "방금 끝냄". */
export const JUST_DONE_MS = 10 * 60_000;
/** More cards than this and the column turns into a wall of boxes. */
export const CARD_CAP = 6;

/** Whoever approves a plan, and whoever gives the verdict, are the two the owner can be waiting on. */
const PLAN_ROLE = 'pm';
const REVIEW_ROLE = 'techlead';

/** A task's title, or the start of its request, on one line. */
export function taskLabel(task: Pick<Task, 'title' | 'prompt'>, max = 80): string {
  const one = (task.title || task.prompt).replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** "고쳤어요 · src/orders.ts" — the same words the 실시간 기록 legend uses. */
export function activityText(entry: Pick<ActivityEntry, 'kind' | 'target'>): string {
  const target = entry.target.replace(/\s+/g, ' ').trim();
  const verb = kindView(entry.kind).label;
  return target ? `${verb} · ${target}` : verb;
}

function minutesSince(iso: string, now: number): number | null {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? null : Math.floor((now - at) / 60_000);
}

function workingStatus(task: Task, now: number): string {
  const minutes = minutesSince(task.updatedAt, now);
  if (minutes === null) return '일하는 중';
  return minutes < 1 ? '일하는 중 · 방금 시작' : `일하는 중 · ${elapsedLabel(minutes)}`;
}

function newestFirst(a: Task, b: Task): number {
  return a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0;
}

function makeCard(role: string, state: StaffState, status: string, task: Task, line: string | null): StaffCard {
  const name = roleKo(role);
  return {
    key: `${state}:${task.id}`,
    role,
    name,
    initial: Array.from(name)[0] ?? '?',
    state,
    status,
    taskId: task.id,
    title: taskLabel(task),
    line,
  };
}

/** "21:40" today, "내일 02:10" tomorrow, "12월 9일 02:10" after that. */
export function wakeLabel(iso: string, now: number): string {
  const at = new Date(iso);
  const today = new Date(now);
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(at) - startOfDay(today)) / 86_400_000);
  if (days <= 0) return clock(iso);
  if (days === 1) return `내일 ${clock(iso)}`;
  return `${at.getMonth() + 1}월 ${at.getDate()}일 ${clock(iso)}`;
}

/**
 * The one line that says the team is resting because a usage window ran out.
 * Claude and Codex have separate windows, so when only one is out the note
 * names it — "다들 쉬어요" would be wrong for the other one's tasks.
 */
export function sleepNote(quota: StaffInput['quota'], now: number): string | null {
  if (!quota) return null;
  const sleepers: { engine: string; until: number }[] = [];
  if (quota.sleeping) sleepers.push({ engine: 'Claude', until: Date.parse(quota.sleepUntil ?? '') });
  if (quota.codex?.sleeping) sleepers.push({ engine: 'Codex', until: Date.parse(quota.codex.sleepUntil ?? '') });
  if (sleepers.length === 0) return null;

  const who = sleepers.length === 1 && quota.codex ? `${sleepers[0].engine} ` : '';
  // The earliest wake-up is the first moment anyone can go back to work.
  const known = sleepers.filter((s) => !Number.isNaN(s.until)).sort((a, b) => a.until - b.until);
  if (known.length === 0) return `${who}사용량을 다 써서 쉬는 중이에요. 풀리면 다시 일해요`;
  const next = known[0].until;
  if (next <= now) return `${who}사용량을 다 써서 쉬는 중이에요. 곧 다시 일해요`;
  return `${who}사용량을 다 써서 ${wakeLabel(new Date(next).toISOString(), now)}에 다시 일해요`;
}

export function buildStaffView(input: StaffInput, cap = CARD_CAP): StaffView {
  const { tasks, runBriefs, latestByRun, quota, now, questions = [] } = input;
  const working: StaffCard[] = [];
  const waiting: { task: Task; card: StaffCard }[] = [];
  const done: { task: Task; card: StaffCard }[] = [];

  for (const task of tasks) {
    const run = task.runId ? runBriefs[task.runId] : undefined;
    const latest = task.runId ? latestByRun[task.runId] : undefined;

    const asked = task.status === 'running' && task.runId ? questions.find((q) => q.runId === task.runId) : undefined;
    if (asked) {
      // M59: the teammate asked the owner something and is holding still for the answer.
      const card = makeCard(asked.role, 'waiting', '질문에 답을 기다려요', task, asked.question.replace(/\s+/g, ' ').trim());
      waiting.push({ task, card });
    } else if (task.status === 'running') {
      // Without a stage yet the newest activity still says who is acting; with
      // neither there is nobody to put on a card, and the list says "시작하는 중".
      const role = run?.currentStage ?? latest?.role;
      if (!role) continue;
      // An older teammate's last file must not sit under the next one's name.
      const fresh = latest && (latest.role === role || latest.stage === role);
      working.push(
        makeCard(role, 'working', workingStatus(task, now), task, fresh ? activityText(latest) : jobKo(role) || null),
      );
    } else if (task.status === 'paused' && task.holdReason === 'plan-approval') {
      const card = makeCard(PLAN_ROLE, 'waiting', '내 확인을 기다림', task, '계획을 읽고 시작해도 될지 알려 주세요');
      waiting.push({ task, card });
    } else if (task.status === 'needs-review') {
      const card = makeCard(REVIEW_ROLE, 'waiting', '내 확인을 기다림', task, '고칠 점이 남았어요. 받아들일지 정해 주세요');
      waiting.push({ task, card });
    } else if (task.status === 'completed') {
      const age = Date.parse(task.updatedAt);
      if (Number.isNaN(age) || now - age > JUST_DONE_MS) continue;
      // The run's own record of "who is on it" is cleared on completion, so the
      // last thing anyone did names them; every pipeline ends with the lead.
      done.push({ task, card: makeCard(latest?.role ?? REVIEW_ROLE, 'done', '방금 끝냄', task, null) });
    }
  }

  const all = [
    ...working,
    ...waiting.sort((a, b) => newestFirst(a.task, b.task)).map((w) => w.card),
    ...done.sort((a, b) => newestFirst(a.task, b.task)).map((d) => d.card),
  ];
  const busy = new Set(all.map((c) => c.role));

  return {
    cards: all.slice(0, cap),
    hidden: Math.max(0, all.length - cap),
    idle: ROSTER.filter((p) => !busy.has(p.name)).map((p) => ({ role: p.name, name: p.role })),
    sleepNote: sleepNote(quota, now),
  };
}

/**
 * Runs whose newest-activity line can be dropped: their task is known and no
 * longer running (nor finished moments ago, when the line still names who did
 * the last thing). Unknown runs stay — the task list may simply not have
 * caught up with the first activity of a run that just started.
 */
export function staleFeedRuns(
  tasks: readonly Pick<Task, 'runId' | 'status' | 'updatedAt'>[],
  latestByRun: Readonly<Record<string, unknown>>,
  now: number,
): string[] {
  const stale: string[] = [];
  for (const runId of Object.keys(latestByRun)) {
    const task = tasks.find((t) => t.runId === runId);
    if (!task || task.status === 'running') continue;
    const age = Date.parse(task.updatedAt);
    const justDone = task.status === 'completed' && !Number.isNaN(age) && now - age <= JUST_DONE_MS;
    if (!justDone) stale.push(runId);
  }
  return stale;
}
