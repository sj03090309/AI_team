/*
 * Column widths the owner drags (task list, menu, team & assistant). Pure, so
 * the limits can be tested without a browser. The middle column takes what is
 * left and never gets narrower than MAIN_MIN.
 */

export type ColumnKey = 'nav' | 'list' | 'side';
export type ColumnWidths = Record<ColumnKey, number>;

/** Below this the main column (task detail, new task) gets cramped. */
export const MAIN_MIN = 400;

export const COLUMN_LIMITS: Record<ColumnKey, { min: number; max: number }> = {
  nav: { min: 168, max: 320 },
  list: { min: 220, max: 640 },
  side: { min: 260, max: 640 },
};

/** Widths before the owner drags anything — the ones the layout always had. */
export function defaultWidths(viewport: number): ColumnWidths {
  if (viewport >= 1600) return { nav: 216, list: 340, side: 340 };
  if (viewport >= 1360) return { nav: 208, list: 300, side: 320 };
  return { nav: 200, list: 300, side: 320 };
}

/** ≥1360: all four columns. 1024–1359: the right column is a drawer. Below: stacked, nothing to drag. */
export function layoutOf(viewport: number): 'wide' | 'drawer' | 'stacked' {
  if (viewport >= 1360) return 'wide';
  if (viewport >= 1024) return 'drawer';
  return 'stacked';
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/** Columns that sit beside the main one in this layout (the drawer floats over it). */
function besideMain(viewport: number): ColumnKey[] {
  return layoutOf(viewport) === 'wide' ? ['nav', 'list', 'side'] : ['nav', 'list'];
}

/**
 * The widths actually drawn: each within its limits, and — when the window
 * is too narrow for what was saved — the list, then the right column, then
 * the menu give way so the main column keeps MAIN_MIN.
 */
export function fitWidths(wanted: Partial<ColumnWidths>, viewport: number): ColumnWidths {
  const base = defaultWidths(viewport);
  const w: ColumnWidths = { ...base };
  for (const k of Object.keys(base) as ColumnKey[]) {
    const v = wanted[k];
    if (typeof v === 'number' && Number.isFinite(v)) w[k] = clamp(Math.round(v), COLUMN_LIMITS[k].min, COLUMN_LIMITS[k].max);
  }
  const keys = besideMain(viewport);
  let over = keys.reduce((s, k) => s + w[k], 0) + MAIN_MIN - viewport;
  for (const k of ['list', 'side', 'nav'] as const) {
    if (over <= 0) break;
    if (!keys.includes(k)) continue;
    const give = Math.min(over, w[k] - COLUMN_LIMITS[k].min);
    w[k] -= give;
    over -= give;
  }
  return w;
}

/** One column dragged to `width`: kept within its limits and within what the window has left. */
export function resizeColumn(current: ColumnWidths, key: ColumnKey, width: number, viewport: number): ColumnWidths {
  const others = besideMain(viewport)
    .filter((k) => k !== key)
    .reduce((s, k) => s + current[k], 0);
  const room = viewport - MAIN_MIN - others;
  const { min, max } = COLUMN_LIMITS[key];
  return { ...current, [key]: clamp(Math.round(width), min, Math.max(min, Math.min(max, room))) };
}

export const COLUMNS_STORAGE_KEY = 'aiteam.columns';

/** What was saved, keeping only numbers — a broken or old entry is simply ignored. */
export function parseSaved(raw: string | null): Partial<ColumnWidths> & { staff?: number } {
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== 'object') return {};
    const out: Partial<ColumnWidths> & { staff?: number } = {};
    for (const k of ['nav', 'list', 'side', 'staff'] as const) {
      const n = (v as Record<string, unknown>)[k];
      if (typeof n === 'number' && Number.isFinite(n)) out[k] = n;
    }
    return out;
  } catch {
    return {};
  }
}

/** The team part of the right column, as a share of its height (the assistant gets the rest). */
export const STAFF_LIMITS = { min: 12, max: 80 };

export function clampStaff(pct: number): number {
  return clamp(Math.round(pct * 10) / 10, STAFF_LIMITS.min, STAFF_LIMITS.max);
}
