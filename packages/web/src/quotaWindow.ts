import type { QuotaState } from '@aiteam/shared';

/** Claude's usage window. The server rolls it over five hours after it opens. */
export const WINDOW_MS = 5 * 60 * 60 * 1000;

export interface WindowProgress {
  /** 0..1 — how far through the five-hour window we are, by the clock. */
  frac: number;
  elapsedMs: number;
  /** When the window resets (ISO). */
  resetAt: string;
}

/**
 * How far the current usage window has run, by time (M54).
 *
 * The dashboard has no way to know the plan's real cap, so it never shows a
 * "% used" — that would be a made-up number. What it does know for sure is
 * when the window opened and when it resets, so the bar in the status line is
 * a clock: "3:12 of 5:00 gone, resets at 23:30". Null when no window is open
 * (nothing has run yet, or the last one already expired).
 */
export function windowProgress(
  quota: Pick<QuotaState, 'windowStartedAt' | 'windowResetAt'> | null,
  now: number,
): WindowProgress | null {
  if (!quota) return null;
  const start = quota.windowStartedAt ? Date.parse(quota.windowStartedAt) : NaN;
  let reset = quota.windowResetAt ? Date.parse(quota.windowResetAt) : NaN;
  if (Number.isNaN(reset) && !Number.isNaN(start)) reset = start + WINDOW_MS;
  if (Number.isNaN(reset) || reset <= now) return null;
  const begin = Number.isNaN(start) ? reset - WINDOW_MS : start;
  const total = Math.max(1, reset - begin);
  const elapsedMs = Math.min(total, Math.max(0, now - begin));
  return { frac: elapsedMs / total, elapsedMs, resetAt: new Date(reset).toISOString() };
}

/** "3:07" — hours:minutes, for the window clock. */
export function hm(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
}

/** "23:30" — local wall-clock time, 24h. */
export function clock(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** A text gauge like "██████░░░░" — `cells` wide. */
export function gauge(frac: number, cells = 16): string {
  const filled = Math.round(Math.min(1, Math.max(0, frac)) * cells);
  return '█'.repeat(filled) + '░'.repeat(cells - filled);
}
