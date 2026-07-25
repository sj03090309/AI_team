import { getDb } from '../db/index.js';

export interface Lesson {
  /** The lesson itself, one actionable sentence. */
  text: string;
  /** Which stage/agent recorded it (techlead / ceo). */
  source: string;
  /** ISO timestamp. */
  at: string;
}

const MEMORY_SCOPE = 'team';
const MEMORY_KEY = 'lessons';
/** How many lessons to keep. Old ones drop off — a lesson list nobody reads is dead weight. */
const MAX_LESSONS = 30;
/** How many to feed into a new task's PM. Enough to inform, few enough to stay cheap. */
const INJECT_COUNT = 8;

/**
 * The team's accumulated lessons — what makes it get BETTER the more it builds,
 * instead of repeating the same mistakes every run. The tech lead and CEO
 * record a lesson when a run teaches something ("SessionEnd 훅은 stdin JSON
 * 파싱 실패 시 반드시 exit 0"), it's stored here, and the next task's PM sees
 * the recent ones as context. That loop is the "자가 성장".
 *
 * Stored in the shared `memory` table (scope 'team') as a JSON array — the
 * list is small and only touched at run boundaries, so a single row is simpler
 * than a table and safe enough.
 */
export function getLessons(): Lesson[] {
  const row = getDb()
    .prepare('SELECT value FROM memory WHERE scope = ? AND key = ?')
    .get(MEMORY_SCOPE, MEMORY_KEY) as { value: string } | undefined;
  if (!row) return [];
  try {
    const parsed = JSON.parse(row.value) as Lesson[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Appends new lessons, de-duplicated against what's already stored (same text),
 * newest kept when the cap is exceeded. Returns how many were actually added.
 */
export function addLessons(incoming: Array<{ text: string; source: string }>): number {
  if (incoming.length === 0) return 0;
  const existing = getLessons();
  const seen = new Set(existing.map((l) => l.text.trim()));
  const now = new Date().toISOString();

  let added = 0;
  for (const { text, source } of incoming) {
    const t = text.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    existing.push({ text: t.slice(0, 300), source, at: now });
    added += 1;
  }
  if (added === 0) return 0;

  // Keep only the most recent MAX_LESSONS.
  const trimmed = existing.slice(-MAX_LESSONS);
  getDb()
    .prepare(
      `INSERT INTO memory (id, scope, key, value, created_at, updated_at)
       VALUES (@id, @scope, @key, @value, @now, @now)
       ON CONFLICT(id) DO UPDATE SET value = @value, updated_at = @now`,
    )
    .run({
      id: `${MEMORY_SCOPE}:${MEMORY_KEY}`,
      scope: MEMORY_SCOPE,
      key: MEMORY_KEY,
      value: JSON.stringify(trimmed),
      now,
    });
  return added;
}

/**
 * Pulls `- [교훈] ...` lines out of a stage's report. The tech lead and CEO
 * are asked to leave these when a run teaches something reusable.
 */
export function extractLessons(text: string, source: string): Array<{ text: string; source: string }> {
  const out: Array<{ text: string; source: string }> = [];
  for (const line of text.split('\n')) {
    const m = /^\s*[-*]\s*\[교훈\]\s*(.+)$/.exec(line);
    if (m && m[1].trim()) out.push({ text: m[1].trim(), source });
  }
  return out;
}

/** The block injected into a new task's PM prompt, or '' when there's nothing yet. */
export function renderLessonsForPrompt(): string {
  const recent = getLessons().slice(-INJECT_COUNT);
  if (recent.length === 0) return '';
  const lines = recent.map((l) => `- ${l.text}`);
  return [
    '## 팀이 지난 작업들에서 얻은 교훈',
    '아래는 이 팀이 이전 작업에서 실제로 배운 것들이다. 같은 실수를 반복하지 말고 참고하라.',
    '',
    ...lines,
  ].join('\n');
}
