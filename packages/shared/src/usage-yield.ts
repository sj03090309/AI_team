import { z } from 'zod';

/**
 * M59 사용량 양보. The owner uses the same Claude subscription by day as the
 * team uses overnight. In the hours they pick, once the plan's usage window is
 * at least `thresholdPct` used, the team starts no new stage until those hours
 * end or the window refills — a stage already running still finishes. Off by
 * default. Endpoints: GET/PUT /api/usage-yield.
 *
 * Separately, and always on: at WINDOW_END_HOLD_PCT or more, an Opus
 * implementation stage (the biggest kind) waits for the window to refill
 * instead of starting into a limit it would hit halfway.
 *
 * Both act only on a reading Claude actually sent (see UsageReading). Without
 * one, nothing waits.
 */

/** Claude's plan windows, as its rate-limit signal names them (`rateLimitType`). */
export const USAGE_WINDOW_TYPES = [
  'five_hour',
  'seven_day',
  'seven_day_opus',
  'seven_day_sonnet',
  'seven_day_overage_included',
] as const;
export type UsageWindowType = (typeof USAGE_WINDOW_TYPES)[number];

export function isUsageWindowType(value: unknown): value is UsageWindowType {
  return typeof value === 'string' && (USAGE_WINDOW_TYPES as readonly string[]).includes(value);
}

/** What Claude last said about how much of a plan window is used (from its rate-limit signal). */
export interface UsageReading {
  /** Percent of the window used, 0–100 (a little over 100 once past the cap). */
  utilizationPct: number;
  /** Which window the number is for; null when the signal did not say. */
  windowType: UsageWindowType | null;
  /** ISO time the window refills — after it the number means nothing. */
  resetsAt: string;
  /** ISO time the reading arrived. */
  seenAt: string;
}

/** Why new stages are being held back right now, as GET /api/quota reports it. */
export interface UsageGateState {
  /** 'yield' = the owner's hours; 'window-end' = an Opus build waits for the refill. */
  kind: 'yield' | 'window-end';
  /** ISO time it lets go at the latest. */
  until: string;
}

/** At or above this much of a window used, an Opus implementation stage waits for the refill. */
export const WINDOW_END_HOLD_PCT = 90;

/** "HH:MM", 24시간제, 서버가 도는 컴퓨터의 현지 시각. */
export const TIME_OF_DAY_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** 0 = 일요일 … 6 = 토요일. */
export const WEEKDAY_LABELS = ['일', '월', '화', '수', '목', '금', '토'] as const;

const timeSchema = z.string().regex(TIME_OF_DAY_RE, '시각은 00:00 ~ 23:59 형식으로 적어 주세요');

export const usageYieldRangeSchema = z
  .object({
    /** Days the hours START on. "22:00–02:00 on 월" runs Monday night into Tuesday. */
    days: z
      .array(z.number().int().min(0).max(6))
      .min(1, '요일을 하나 이상 골라 주세요')
      .max(7)
      .transform((days) => [...new Set(days)].sort((a, b) => a - b)),
    start: timeSchema,
    /** Earlier than `start` = the next day (crosses midnight). */
    end: timeSchema,
  })
  .refine((r) => r.start !== r.end, { message: '시작과 끝 시각이 같아요', path: ['end'] });
export type UsageYieldRange = z.infer<typeof usageYieldRangeSchema>;

export const USAGE_YIELD_MAX_RANGES = 6;

export const usageYieldSettingsSchema = z
  .object({
    enabled: z.boolean(),
    /** Yield once the window is at least this many percent used. */
    thresholdPct: z.number().int().min(10, '기준은 10% 이상이어야 해요').max(95, '기준은 95% 이하여야 해요'),
    ranges: z.array(usageYieldRangeSchema).max(USAGE_YIELD_MAX_RANGES, `시간대는 ${USAGE_YIELD_MAX_RANGES}개까지예요`),
  })
  .refine((s) => !s.enabled || s.ranges.length > 0, { message: '켜려면 시간대를 하나 이상 정해 주세요', path: ['ranges'] });
export type UsageYieldSettings = z.infer<typeof usageYieldSettingsSchema>;

export const DEFAULT_USAGE_YIELD_SETTINGS: UsageYieldSettings = {
  enabled: false,
  thresholdPct: 60,
  ranges: [{ days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' }],
};

/** A fresh copy of the defaults, safe to mutate. */
export function defaultUsageYieldSettings(): UsageYieldSettings {
  return {
    ...DEFAULT_USAGE_YIELD_SETTINGS,
    ranges: DEFAULT_USAGE_YIELD_SETTINGS.ranges.map((r) => ({ ...r, days: [...r.days] })),
  };
}

// --- the owner's hours, in this computer's local time -----------------------

function atTime(day: Date, hhmm: string): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), Number(hhmm.slice(0, 2)), Number(hhmm.slice(3, 5)));
}

function addDays(day: Date, n: number): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + n);
}

/** The end of the stretch of `ranges` that contains `t`, or null when none does. */
function endOfRangeAt(ranges: readonly UsageYieldRange[], t: Date): Date | null {
  let best: Date | null = null;
  for (const range of ranges) {
    // A range that crosses midnight may have started yesterday.
    for (const offset of [-1, 0]) {
      const day = addDays(t, offset);
      if (!range.days.includes(day.getDay())) continue;
      const start = atTime(day, range.start);
      const end = range.end > range.start ? atTime(day, range.end) : atTime(addDays(day, 1), range.end);
      if (start.getTime() <= t.getTime() && t.getTime() < end.getTime() && (!best || end > best)) best = end;
    }
  }
  return best;
}

/**
 * When the owner's hours that `now` falls in end — null outside them.
 * Back-to-back hours (09–12 and 12–18) read as one stretch ending at 18:00.
 */
export function yieldRangeEnd(ranges: readonly UsageYieldRange[], now: Date): Date | null {
  let end = endOfRangeAt(ranges, now);
  if (!end) return null;
  // Bounded: hours that cover the whole week still end somewhere for this check.
  for (let i = 0; i < 14; i++) {
    const next = endOfRangeAt(ranges, end);
    if (!next || next.getTime() <= end.getTime()) break;
    end = next;
  }
  return end;
}

// --- words ---------------------------------------------------------------------

/** "이번 5시간 창", "이번 주 한도", … */
export function usageWindowLabel(type: UsageWindowType | null): string {
  switch (type) {
    case 'five_hour':
      return '이번 5시간 창';
    case 'seven_day':
    case 'seven_day_overage_included':
      return '이번 주 한도';
    case 'seven_day_opus':
      return '이번 주 Opus 한도';
    case 'seven_day_sonnet':
      return '이번 주 Sonnet 한도';
    default:
      return '이번 사용 창';
  }
}

/** "이번 5시간 창 62% 사용". */
export function usageReadingText(reading: Pick<UsageReading, 'utilizationPct' | 'windowType'>): string {
  return `${usageWindowLabel(reading.windowType)} ${Math.round(reading.utilizationPct)}% 사용`;
}
