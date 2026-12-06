/**
 * Small formatting helpers shared by the panels.
 *
 * Kept separate from agents.ts (the roster) — these are about how a number or
 * a moment reads, not about who is on the team.
 */

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * "오전 05:03" for today, "어제 05:03", otherwise "8월 8일 05:03".
 *
 * Time alone used to be all the chat showed, so a hand-off from two months ago
 * read as something that happened this morning.
 */
export function whenLabel(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
  if (sameDay(d, now)) return time;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, yesterday)) return `어제 ${time}`;
  const date = d.toLocaleDateString('ko-KR', {
    month: 'long',
    day: 'numeric',
    ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  });
  return `${date} ${time}`;
}

/** "8월 8일" / "오늘" / "어제" — the date part only, for row captions. */
export function dayLabel(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (sameDay(d, now)) return '오늘';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, yesterday)) return '어제';
  return d.toLocaleDateString('ko-KR', {
    month: 'long',
    day: 'numeric',
    ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  });
}

/**
 * A token count the way it is said out loud: 9,009,500 → "901만".
 *
 * The overview card truncated "9,009,500" to "9,009,…" — the one figure in the
 * row that could not be read at a glance. Exact numbers stay in the tooltip.
 */
export function compactCount(n: number): string {
  if (n < 10_000) return n.toLocaleString('ko-KR');
  if (n < 100_000_000) {
    const man = n / 10_000;
    return `${man < 100 ? man.toFixed(1).replace(/\.0$/, '') : Math.round(man).toLocaleString('ko-KR')}만`;
  }
  const eok = n / 100_000_000;
  return `${eok < 100 ? eok.toFixed(1).replace(/\.0$/, '') : Math.round(eok).toLocaleString('ko-KR')}억`;
}

/** First line of a task's text, cut to fit a header. */
export function headline(text: string, max = 48): string {
  const first = text.trim().split('\n')[0] ?? '';
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

/**
 * An error as the owner should read it (M58). Server routes answer in Korean
 * when the reason is something the owner can act on ("이미 끝난 작업이에요");
 * anything else is a transport detail like "Failed to ask (HTTP 500)", which
 * goes to the console and is replaced by the plain fallback.
 */
export function friendlyError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  if (/[가-힣]/.test(raw)) return raw;
  if (raw) console.warn('[aiteam]', raw);
  return fallback;
}
