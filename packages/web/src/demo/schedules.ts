import {
  computeNextRunAt,
  createScheduleSchema,
  updateScheduleSchema,
  type Schedule,
  type Task,
} from '@aiteam/shared';
import type { DemoState } from './state';
import { DAY, iso } from './util';

/**
 * The demo's 예약 (M56-⑧): two example schedules kept beside the demo state,
 * and the same five endpoints the server has. Kept apart from DemoState so the
 * fixture doesn't have to know about them. Nothing fires on its own here —
 * "지금 한 번 실행" is the way to see one turn into a task.
 */
interface Reply {
  status: number;
  body: unknown;
}

const ok = (body: unknown, status = 200): Reply => ({ status, body });
const fail = (status: number, error: string): Reply => ({ status, body: { error } });

const byState = new WeakMap<DemoState, Schedule[]>();
let counter = 0;

function nextIso(rule: Pick<Schedule, 'repeat' | 'timeOfDay' | 'weekday'>, now: number): string | null {
  return computeNextRunAt(rule, new Date(now))?.toISOString() ?? null;
}

function seed(now: number): Schedule[] {
  const at = iso(now - 30 * DAY);
  const base = { preset: 'auto', planFirst: false, isolated: false, solo: false, lastError: null, enabled: true, createdAt: at, updatedAt: at };
  const nightly: Schedule = {
    ...base,
    id: 'sch-demo-1',
    title: '밤마다 깨진 테스트 고치기',
    prompt: '테스트를 돌려 보고 깨진 게 있으면 고쳐 주세요.',
    workspacePath: '/demo/todo-app',
    engine: 'codex',
    repeat: 'daily',
    timeOfDay: '02:00',
    weekday: null,
    nextRunAt: null,
    lastRunAt: null,
    lastTaskId: null,
  };
  const weekly: Schedule = {
    ...base,
    id: 'sch-demo-2',
    title: '월요일 아침 의존성 점검',
    prompt: '오래된 의존성이 있는지 보고, 안전하게 올릴 수 있는 것만 올려 주세요.',
    workspacePath: '/demo/shop-api',
    engine: 'claude',
    planFirst: true,
    repeat: 'weekly',
    timeOfDay: '09:00',
    weekday: 1,
    nextRunAt: null,
    lastRunAt: null,
    lastTaskId: null,
  };
  for (const s of [nightly, weekly]) {
    s.nextRunAt = nextIso(s, now);
    // As if it ran at its last slot: one period before the next.
    if (s.nextRunAt) s.lastRunAt = iso(new Date(s.nextRunAt).getTime() - (s.repeat === 'weekly' ? 7 : 1) * DAY);
  }
  return [nightly, weekly];
}

function schedulesOf(state: DemoState, now: number): Schedule[] {
  let list = byState.get(state);
  if (!list) {
    list = seed(now);
    byState.set(state, list);
  }
  return list;
}

function sorted(list: Schedule[]): Schedule[] {
  return [...list].sort(
    (a, b) =>
      Number(b.enabled) - Number(a.enabled) ||
      (a.nextRunAt ?? '￿').localeCompare(b.nextRunAt ?? '￿') ||
      b.createdAt.localeCompare(a.createdAt),
  );
}

const missing = (id: string) => fail(404, `예약 "${id}"을(를) 찾지 못했어요. 목록을 새로고침해 보세요.`);

export function listDemoSchedules(state: DemoState, now: number): Reply {
  return ok({ schedules: sorted(schedulesOf(state, now)) });
}

export function createDemoSchedule(state: DemoState, now: number, body: unknown): Reply {
  const parsed = createScheduleSchema.safeParse(body);
  if (!parsed.success) return fail(400, parsed.error.issues[0]?.message ?? '입력한 내용을 다시 확인해 주세요');
  const b = parsed.data;
  const weekday = b.repeat === 'weekly' ? (b.weekday ?? null) : null;
  const at = iso(now);
  counter += 1;
  const schedule: Schedule = {
    id: `sch-demo-new-${counter}`,
    title: b.title?.trim() || null,
    prompt: b.prompt,
    workspacePath: b.workspacePath,
    preset: b.preset?.trim() || 'auto',
    engine: b.engine ?? 'codex',
    planFirst: b.planFirst ?? false,
    isolated: b.isolated ?? false,
    solo: b.solo ?? false,
    repeat: b.repeat,
    timeOfDay: b.timeOfDay,
    weekday,
    nextRunAt: nextIso({ repeat: b.repeat, timeOfDay: b.timeOfDay, weekday }, now),
    lastRunAt: null,
    lastTaskId: null,
    lastError: null,
    enabled: true,
    createdAt: at,
    updatedAt: at,
  };
  schedulesOf(state, now).push(schedule);
  return ok(schedule, 201);
}

export function patchDemoSchedule(state: DemoState, now: number, id: string, body: unknown): Reply {
  const s = schedulesOf(state, now).find((x) => x.id === id);
  if (!s) return missing(id);
  const parsed = updateScheduleSchema.safeParse(body);
  if (!parsed.success) return fail(400, parsed.error.issues[0]?.message ?? '입력한 내용을 다시 확인해 주세요');
  const b = parsed.data;
  const wasOn = s.enabled;
  const before = `${s.repeat} ${s.timeOfDay} ${s.weekday}`;
  if (b.title !== undefined) s.title = b.title?.trim() || null;
  if (b.prompt !== undefined) s.prompt = b.prompt;
  if (b.workspacePath !== undefined) s.workspacePath = b.workspacePath;
  if (b.preset !== undefined) s.preset = b.preset;
  if (b.engine !== undefined) s.engine = b.engine;
  if (b.planFirst !== undefined) s.planFirst = b.planFirst;
  if (b.isolated !== undefined) s.isolated = b.isolated;
  if (b.solo !== undefined) s.solo = b.solo;
  if (b.repeat !== undefined) s.repeat = b.repeat;
  if (b.timeOfDay !== undefined) s.timeOfDay = b.timeOfDay;
  if (b.weekday !== undefined) s.weekday = b.weekday;
  if (s.repeat !== 'weekly') s.weekday = null;
  else if (s.weekday == null) return fail(400, '매주 반복은 요일을 골라주세요');
  if (b.enabled !== undefined) s.enabled = b.enabled;
  if (!s.enabled) s.nextRunAt = null;
  else if (!wasOn || before !== `${s.repeat} ${s.timeOfDay} ${s.weekday}` || !s.nextRunAt) s.nextRunAt = nextIso(s, now);
  s.updatedAt = iso(now);
  return ok(s);
}

export function deleteDemoSchedule(state: DemoState, now: number, id: string): Reply {
  const list = schedulesOf(state, now);
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) return missing(id);
  list.splice(i, 1);
  return ok({ deleted: true });
}

/** `queue` adds the task to the demo queue and sends its event — see api.ts. */
export function runDemoScheduleNow(state: DemoState, now: number, id: string, queue: (s: Schedule) => Task): Reply {
  const s = schedulesOf(state, now).find((x) => x.id === id);
  if (!s) return missing(id);
  const task = queue(s);
  s.lastRunAt = iso(now);
  s.lastTaskId = task.id;
  s.updatedAt = iso(now);
  return ok({ task, schedule: s }, 201);
}
