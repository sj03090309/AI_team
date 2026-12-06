function dayStart(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/**
 * "23:40" / "내일 03:10" / "12/9 03:10" — when the queue is expected to be
 * done. A bare clock time is a lie once the answer is on another day, so the
 * day is said whenever it is not today. Null when there is nothing to say: no
 * estimate, an unreadable one, or one already in the past (an estimate the
 * clock has overtaken is not an estimate).
 */
export function etaLabel(etaAt: string | null | undefined, now: number): string | null {
  if (!etaAt) return null;
  const eta = new Date(etaAt);
  if (Number.isNaN(eta.getTime()) || eta.getTime() <= now) return null;
  const hhmm = `${String(eta.getHours()).padStart(2, '0')}:${String(eta.getMinutes()).padStart(2, '0')}`;
  const days = Math.round((dayStart(eta) - dayStart(new Date(now))) / 86_400_000);
  if (days === 0) return hhmm;
  if (days === 1) return `내일 ${hhmm}`;
  return `${eta.getMonth() + 1}/${eta.getDate()} ${hhmm}`;
}
