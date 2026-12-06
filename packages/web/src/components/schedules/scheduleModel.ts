import {
  TIME_OF_DAY_RE,
  computeNextRunAt,
  type Schedule,
  type ScheduleRepeat,
  type ScheduleRule,
} from '@aiteam/shared';

/**
 * M56-⑧ 반복·예약 작업 — how a schedule reads on screen. Pure, so it can be
 * tested without a browser: every label takes `now` instead of reading the clock.
 */

/** The composer's "언제 할까요": right now (an ordinary task) or one of the schedule kinds. */
export type ScheduleWhen = 'now' | ScheduleRepeat;

export interface ScheduleDraft {
  when: ScheduleWhen;
  /** "HH:MM" local time. */
  time: string;
  /** 0 = 일 … 6 = 토, used when `when` is 'weekly'. */
  weekday: number;
}

export const WHEN_OPTIONS: readonly { key: ScheduleWhen; label: string }[] = [
  { key: 'now', label: '지금' },
  { key: 'once', label: '한 번' },
  { key: 'daily', label: '매일' },
  { key: 'weekly', label: '매주' },
];

export const WEEKDAY_KO = ['일', '월', '화', '수', '목', '금', '토'] as const;

/** Overnight is the point of an unattended team; Monday for weekly. */
export const DEFAULT_SCHEDULE_DRAFT: ScheduleDraft = { when: 'now', time: '02:00', weekday: 1 };

const pad = (n: number) => String(n).padStart(2, '0');
const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** "매일 02:00" / "매주 월 09:00" / "한 번 23:00". */
export function ruleLabel(rule: ScheduleRule): string {
  if (rule.repeat === 'daily') return `매일 ${rule.timeOfDay}`;
  if (rule.repeat === 'weekly') return `매주 ${WEEKDAY_KO[rule.weekday ?? 0] ?? '?'} ${rule.timeOfDay}`;
  return `한 번 ${rule.timeOfDay}`;
}

/**
 * A moment said the way people say it: "오늘 23:00", "내일 02:00", "모레 02:00",
 * then "12월 14일 (월) 09:00" — the weekday matters once it's further out.
 */
export function momentLabel(at: Date | string, now: Date = new Date()): string {
  const d = typeof at === 'string' ? new Date(at) : at;
  const days = Math.round((dayStart(d) - dayStart(now)) / 86_400_000);
  if (days === 0) return `오늘 ${hm(d)}`;
  if (days === 1) return `내일 ${hm(d)}`;
  if (days === 2) return `모레 ${hm(d)}`;
  if (days === -1) return `어제 ${hm(d)}`;
  const year = d.getFullYear() !== now.getFullYear() ? `${d.getFullYear()}년 ` : '';
  return `${year}${d.getMonth() + 1}월 ${d.getDate()}일 (${WEEKDAY_KO[d.getDay()]}) ${hm(d)}`;
}

/** What the panel says about when a schedule runs next. */
export function nextRunLabel(schedule: Pick<Schedule, 'enabled' | 'nextRunAt' | 'repeat' | 'lastRunAt'>, now = new Date()): string {
  if (!schedule.enabled) return schedule.repeat === 'once' && schedule.lastRunAt ? '끝났어요' : '꺼둠';
  if (!schedule.nextRunAt) return '다음 시각 없음';
  return `다음: ${momentLabel(schedule.nextRunAt, now)}`;
}

/** The rule a draft describes, or null for "지금" / a time that isn't HH:MM. */
export function draftRule(draft: ScheduleDraft): ScheduleRule | null {
  if (draft.when === 'now' || !TIME_OF_DAY_RE.test(draft.time)) return null;
  return { repeat: draft.when, timeOfDay: draft.time, weekday: draft.when === 'weekly' ? draft.weekday : null };
}

/**
 * The composer's sentence for a scheduled hand-off: "매일 02:00에 맡겨요 — 처음은
 * 내일 02:00". Null while "지금" is picked.
 */
export function draftHint(draft: ScheduleDraft, now: Date = new Date()): string | null {
  if (draft.when === 'now') return null;
  const rule = draftRule(draft);
  if (!rule) return '시각을 00:00 ~ 23:59 로 골라주세요.';
  const next = computeNextRunAt(rule, now);
  if (!next) return null;
  if (rule.repeat === 'once') return `${momentLabel(next, now)}에 한 번 맡겨요.`;
  return `${ruleLabel(rule)}에 맡겨요 — 처음은 ${momentLabel(next, now)}.`;
}

/** The composer's line after 예약하기 worked. */
export function scheduledNotice(schedule: Pick<Schedule, 'repeat' | 'timeOfDay' | 'weekday' | 'nextRunAt'>, now = new Date()): string {
  const first = schedule.nextRunAt ? momentLabel(schedule.nextRunAt, now) : null;
  const when =
    schedule.repeat === 'once'
      ? `${first ?? schedule.timeOfDay}에 맡길게요`
      : `${ruleLabel(schedule)}에 맡길게요${first ? ` (처음은 ${first})` : ''}`;
  return `예약했어요 — ${when}. 더 보기의 ‘예약’에서 끄거나 지울 수 있어요.`;
}

/** A schedule's display name: its title, else the first line of what it does. */
export function scheduleName(schedule: Pick<Schedule, 'title' | 'prompt'>, max = 60): string {
  const raw = schedule.title?.trim() || schedule.prompt.trim().split('\n')[0] || '';
  return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
}
