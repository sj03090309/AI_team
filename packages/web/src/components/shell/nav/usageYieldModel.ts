import {
  TIME_OF_DAY_RE,
  USAGE_YIELD_MAX_RANGES,
  WEEKDAY_LABELS,
  type UsageYieldRange,
  type UsageYieldSettings,
} from '@aiteam/shared';

/**
 * The 내 몫 남기기 panel's logic (M59), kept out of the component so it can be
 * tested without a browser. The server checks everything again on save; this
 * only lets the panel say what is wrong before the round trip.
 */

/** The choices the panel offers for "start yielding at N% used". */
export const THRESHOLD_CHOICES = [40, 50, 60, 70, 80] as const;

/** Monday first, the way the week reads in Korean calendars. */
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

const WEEKDAYS = [1, 2, 3, 4, 5];
const WEEKEND = [0, 6];
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

function same(a: readonly number[], b: readonly number[]): boolean {
  const x = [...a].sort((p, q) => p - q);
  const y = [...b].sort((p, q) => p - q);
  return x.length === y.length && x.every((d, i) => d === y[i]);
}

/** "평일", "주말", "매일", or "월·수·금". */
export function daysLabel(days: readonly number[]): string {
  if (days.length === 0) return '요일 없음';
  if (same(days, EVERY_DAY)) return '매일';
  if (same(days, WEEKDAYS)) return '평일';
  if (same(days, WEEKEND)) return '주말';
  return WEEK_ORDER.filter((d) => days.includes(d))
    .map((d) => WEEKDAY_LABELS[d])
    .join('·');
}

/** "평일 09:00–18:00", "금 22:00–다음 날 02:00". */
export function rangeLabel(range: UsageYieldRange): string {
  const overnight = range.end < range.start;
  return `${daysLabel(range.days)} ${range.start}–${overnight ? '다음 날 ' : ''}${range.end}`;
}

/** What the usage card's button says after its name: "켜짐 · 60%" or "꺼짐". */
export function yieldBadge(settings: UsageYieldSettings | null): string {
  if (!settings) return '';
  return settings.enabled ? `켜짐 · ${settings.thresholdPct}%` : '꺼짐';
}

/** The whole setting in one line, for the button's tooltip. */
export function yieldSummary(settings: UsageYieldSettings | null): string {
  if (!settings) return '';
  if (!settings.enabled) return '꺼짐';
  const hours = settings.ranges.map(rangeLabel).join(', ');
  return `${hours} · ${settings.thresholdPct}%부터`;
}

/** Turns one day on or off, kept sorted. */
export function toggleDay(days: readonly number[], day: number): number[] {
  const next = days.includes(day) ? days.filter((d) => d !== day) : [...days, day];
  return next.sort((a, b) => a - b);
}

/** A new range for "+ 시간대 추가": weekday office hours, the most common case. */
export function newRange(): UsageYieldRange {
  return { days: [...WEEKDAYS], start: '09:00', end: '18:00' };
}

export function canAddRange(settings: UsageYieldSettings): boolean {
  return settings.ranges.length < USAGE_YIELD_MAX_RANGES;
}

export interface YieldFormErrors {
  /** About the list as a whole. */
  ranges?: string;
  /** Per range, by index. */
  range: Record<number, string>;
}

export function yieldFormErrors(form: UsageYieldSettings): YieldFormErrors {
  const errors: YieldFormErrors = { range: {} };
  form.ranges.forEach((r, i) => {
    if (r.days.length === 0) errors.range[i] = '요일을 하나 이상 골라 주세요';
    else if (!TIME_OF_DAY_RE.test(r.start) || !TIME_OF_DAY_RE.test(r.end)) errors.range[i] = '시각을 00:00 ~ 23:59로 적어 주세요';
    else if (r.start === r.end) errors.range[i] = '시작과 끝 시각이 같아요';
  });
  if (form.enabled && form.ranges.length === 0) errors.ranges = '켜려면 시간대를 하나 이상 정해 주세요';
  return errors;
}

export function hasYieldErrors(errors: YieldFormErrors): boolean {
  return errors.ranges != null || Object.keys(errors.range).length > 0;
}

/** Compares as the server would store it (days sorted). */
export function sameYieldSettings(a: UsageYieldSettings, b: UsageYieldSettings): boolean {
  const norm = (s: UsageYieldSettings) =>
    JSON.stringify([s.enabled, s.thresholdPct, s.ranges.map((r) => [[...r.days].sort((p, q) => p - q), r.start, r.end])]);
  return norm(a) === norm(b);
}

/** Whether a range crosses midnight — the panel says "다음 날" next to the end. */
export function isOvernight(range: Pick<UsageYieldRange, 'start' | 'end'>): boolean {
  return TIME_OF_DAY_RE.test(range.start) && TIME_OF_DAY_RE.test(range.end) && range.end < range.start;
}
