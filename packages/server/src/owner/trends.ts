import { getDb } from '../db/index.js';

/**
 * What each teammate has concluded about the current state of their craft.
 *
 * Separate storage from owner/lessons.ts on purpose. Lessons are earned from
 * real work on a real repo and are precious; trend notes are produced on a
 * schedule and get rewritten wholesale each study. Sharing one store would let
 * a nightly study loop push hard-won lessons out past MAX_LESSONS.
 *
 * The stance is the point. The owner's requirement was explicitly that the
 * team not follow fashion — a trend that is risky, or that only makes sense at
 * a scale this team will never hit, should be recorded as something to adapt
 * or avoid, with the reason. A note without a stance is just a headline.
 */

const MEMORY_SCOPE = 'trends';
/** Per role, so a study only ever rewrites that one teammate's notes. */
const MAX_NOTES_PER_ROLE = 8;

export type TrendStance = 'adopt' | 'adapt' | 'avoid';

export interface TrendNote {
  /** The practice itself, in one line. */
  text: string;
  stance: TrendStance;
  /** Why this stance — for 'adapt'/'avoid' this is the whole value of the note. */
  reason: string;
}

export interface RoleTrends {
  role: string;
  notes: TrendNote[];
  /** ISO timestamp of the study that produced these. */
  studiedAt: string;
}

const STANCE_KO: Record<TrendStance, string> = {
  adopt: '도입',
  adapt: '보완해서 도입',
  avoid: '지양',
};

/** Accepts either the Korean words the agent writes or the English keys. */
export function parseStance(raw: string): TrendStance | null {
  const v = raw.trim().toLowerCase();
  if (/^(도입|adopt)$/.test(v)) return 'adopt';
  if (/(보완|adapt)/.test(v)) return 'adapt';
  if (/^(지양|피함|avoid)$/.test(v)) return 'avoid';
  return null;
}

/**
 * Pulls trend notes out of a study session's report.
 *
 * Format the agent is asked for:
 *   - [흐름] <한 줄 설명> :: <도입|보완|지양> :: <이유>
 *
 * Anything that doesn't match is ignored rather than guessed at — a
 * half-parsed note would be injected into a working agent's prompt.
 */
export function parseTrendNotes(text: string): TrendNote[] {
  const notes: TrendNote[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*[-*]\s*\[흐름\]\s*(.+?)\s*::\s*(.+?)\s*::\s*(.+)$/.exec(line);
    if (!m) continue;
    const stance = parseStance(m[2]);
    if (!stance) continue;
    const body = m[1].trim().slice(0, 200);
    const reason = m[3].trim().slice(0, 300);
    if (!body || !reason) continue;
    notes.push({ text: body, stance, reason });
    if (notes.length >= MAX_NOTES_PER_ROLE) break;
  }
  return notes;
}

export function getRoleTrends(role: string): RoleTrends | null {
  const row = getDb()
    .prepare('SELECT value, updated_at FROM memory WHERE scope = ? AND key = ?')
    .get(MEMORY_SCOPE, role) as { value: string; updated_at: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as unknown;
    if (!Array.isArray(parsed)) return null;
    const notes = parsed.filter(
      (n): n is TrendNote =>
        typeof (n as TrendNote)?.text === 'string' &&
        typeof (n as TrendNote)?.reason === 'string' &&
        ['adopt', 'adapt', 'avoid'].includes((n as TrendNote)?.stance),
    );
    return { role, notes, studiedAt: row.updated_at };
  } catch {
    return null;
  }
}

/** Replaces a role's notes wholesale — a study is a revision, not an append. */
export function saveRoleTrends(role: string, notes: TrendNote[]): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO memory (id, scope, key, value, created_at, updated_at)
       VALUES (@id, @scope, @key, @value, @now, @now)
       ON CONFLICT(id) DO UPDATE SET value = @value, updated_at = @now`,
    )
    .run({
      id: `${MEMORY_SCOPE}:${role}`,
      scope: MEMORY_SCOPE,
      key: role,
      value: JSON.stringify(notes.slice(0, MAX_NOTES_PER_ROLE)),
      now,
    });
}

export function listAllTrends(): RoleTrends[] {
  const rows = getDb()
    .prepare('SELECT key FROM memory WHERE scope = ? ORDER BY updated_at DESC')
    .all(MEMORY_SCOPE) as Array<{ key: string }>;
  return rows
    .map((r) => getRoleTrends(r.key))
    .filter((t): t is RoleTrends => t !== null && t.notes.length > 0);
}

/**
 * The block injected into a working agent's system prompt.
 *
 * 'avoid' notes are included, not filtered out — knowing what the team decided
 * NOT to chase is what stops the next session from proposing it again.
 */
export function renderTrendsForPrompt(role: string): string {
  const trends = getRoleTrends(role);
  if (!trends || trends.notes.length === 0) return '';

  const lines = trends.notes.map((n) => `- (${STANCE_KO[n.stance]}) ${n.text} — ${n.reason}`);
  return [
    '## 요즘 흐름 (이 직무에 대해 팀이 스스로 정리한 것)',
    '아래는 유행이라서가 아니라, 팀이 한 번 걸러서 판단해 둔 것들이다.',
    '"지양"으로 표시된 것은 이유와 함께 피하고, "보완"은 적힌 보완책까지 같이 적용해라.',
    '이 작업에 해당하지 않으면 무시해도 된다 — 흐름을 맞추려고 요구에 없는 걸 만들지 마라.',
    ...lines,
  ].join('\n');
}
