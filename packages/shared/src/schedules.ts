import { z } from 'zod';
import { TASK_ENGINES, type TaskEngine } from './task.js';

/**
 * ⑧ (M56) 반복·예약 작업: "오늘 밤 23:00에", "매일 02:00에", "매주 월 09:00에"
 * 저장해 둔 일을 큐에 넣는다. 정해진 시각이 되면 서버가 POST /api/tasks 와
 * 똑같은 평범한 작업을 하나 만든다 — 예약 자체는 일을 하지 않는다.
 */
export const SCHEDULE_REPEATS = ['once', 'daily', 'weekly'] as const;
export type ScheduleRepeat = (typeof SCHEDULE_REPEATS)[number];

/** "HH:MM", 24시간제, 서버가 도는 컴퓨터의 현지 시각. */
export const TIME_OF_DAY_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface Schedule {
  id: string;
  title: string | null;
  prompt: string;
  workspacePath: string;
  preset: string;
  engine: TaskEngine;
  planFirst: boolean;
  isolated: boolean;
  /** 혼자 빠르게 (M59) — handed to every task the schedule queues. */
  solo: boolean;
  repeat: ScheduleRepeat;
  /** "HH:MM" local time. */
  timeOfDay: string;
  /** 0 = 일요일 … 6 = 토요일. 매주일 때만. */
  weekday: number | null;
  /** 다음에 큐에 넣을 시각 (ISO). 꺼져 있으면 null. */
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastTaskId: string | null;
  /** 마지막 차례를 건너뛴 이유 (예: 폴더가 사라짐). 다음에 제대로 돌면 지워진다. */
  lastError: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

const timeOfDaySchema = z.string().regex(TIME_OF_DAY_RE, '시각은 00:00 ~ 23:59 형식으로 적어주세요');
const weekdaySchema = z.number().int().min(0, '요일은 0(일)~6(토)이에요').max(6, '요일은 0(일)~6(토)이에요');

/** POST /api/schedules body. */
export const createScheduleSchema = z
  .object({
    title: z.string().optional(),
    prompt: z.string().trim().min(1, '무엇을 할지 적어주세요'),
    workspacePath: z.string().min(1, '어느 폴더에서 할지 골라주세요'),
    preset: z.string().optional(),
    engine: z.enum(TASK_ENGINES).optional(),
    planFirst: z.boolean().optional(),
    isolated: z.boolean().optional(),
    solo: z.boolean().optional(),
    repeat: z.enum(SCHEDULE_REPEATS, { errorMap: () => ({ message: '반복은 한 번·매일·매주 중 하나예요' }) }),
    timeOfDay: timeOfDaySchema,
    weekday: weekdaySchema.nullable().optional(),
  })
  .refine((v) => v.repeat !== 'weekly' || v.weekday != null, {
    message: '매주 반복은 요일을 골라주세요',
    path: ['weekday'],
  });
export type CreateScheduleInput = z.infer<typeof createScheduleSchema>;

/** PATCH /api/schedules/:id body — every field optional. */
export const updateScheduleSchema = z.object({
  title: z.string().nullable().optional(),
  prompt: z.string().trim().min(1, '무엇을 할지 적어주세요').optional(),
  workspacePath: z.string().min(1).optional(),
  preset: z.string().optional(),
  engine: z.enum(TASK_ENGINES).optional(),
  planFirst: z.boolean().optional(),
  isolated: z.boolean().optional(),
  solo: z.boolean().optional(),
  repeat: z.enum(SCHEDULE_REPEATS).optional(),
  timeOfDay: timeOfDaySchema.optional(),
  weekday: weekdaySchema.nullable().optional(),
  enabled: z.boolean().optional(),
});
export type UpdateScheduleInput = z.infer<typeof updateScheduleSchema>;

export interface ScheduleRule {
  repeat: ScheduleRepeat;
  timeOfDay: string;
  weekday?: number | null;
}

/**
 * The first moment strictly after `after` that matches the rule, in the local
 * time zone of whoever runs this — or null for a rule that can never match.
 *
 * 'once' means "the next HH:MM" (today if it is still ahead, otherwise
 * tomorrow); the caller turns the schedule off once it has fired.
 *
 * Daylight saving: dates are built with the local-time Date constructor, so a
 * time that doesn't exist on a spring-forward day (02:30 when clocks jump from
 * 02:00 to 03:00) runs at the shifted time (03:30) that day rather than being
 * skipped, and an hour that happens twice on a fall-back day runs once, at
 * the first of the two — the next look starts strictly after it.
 */
export function computeNextRunAt(rule: ScheduleRule, after: Date): Date | null {
  const m = TIME_OF_DAY_RE.exec(rule.timeOfDay);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(rule.timeOfDay.slice(3, 5));
  if (rule.repeat === 'weekly' && (rule.weekday == null || rule.weekday < 0 || rule.weekday > 6)) return null;
  // Eight days covers "today" plus a full week ahead for the weekly case.
  for (let i = 0; i <= 8; i++) {
    const day = new Date(after.getFullYear(), after.getMonth(), after.getDate() + i);
    if (rule.repeat === 'weekly' && day.getDay() !== rule.weekday) continue;
    const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hh, mm, 0, 0);
    if (at.getTime() > after.getTime()) return at;
  }
  return null;
}
