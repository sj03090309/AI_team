import { getDb } from '../db/index.js';

export interface Lesson {
  /** The lesson itself, one actionable sentence. */
  text: string;
  /** Which stage/agent recorded it most recently. */
  source: string;
  /** ISO timestamp of the last time it was learned or re-learned. */
  at: string;
  /**
   * How many separate runs have taught this same lesson.
   *
   * The whole point of the counter: a lesson the team keeps re-learning is one
   * it keeps FAILING to apply, which makes it far more valuable than something
   * noted once and never hit again. Ranking by hits (before recency) is what
   * turns a flat note-pile into something that actually corrects behaviour.
   */
  hits: number;
  /**
   * Which agents this applies to (stage names). Empty = everyone.
   * A frontend lesson injected into the DevOps prompt is pure token waste
   * and dilutes the lessons that do matter to that role.
   */
  roles: string[];
  /** Workspace it was learned in, for project-specific gotchas. null = general. */
  workspacePath: string | null;
}

const MEMORY_SCOPE = 'team';
const MEMORY_KEY = 'lessons';
/**
 * How many lessons to keep. Larger than before because eviction is no longer
 * blind: the least-reinforced, oldest ones go first, so a hard-won lesson
 * survives a burst of one-off notes.
 */
const MAX_LESSONS = 80;
/** How many to feed a single agent. Enough to inform, few enough to stay cheap. */
const INJECT_COUNT = 6;

/** Stage names that may appear in a `[교훈:frontend,qa]` tag. */
const KNOWN_ROLES = new Set([
  'pm',
  'designer',
  'backend',
  'frontend',
  'qa',
  'techlead',
  'devops',
  'ceo',
]);

interface StoredLesson {
  text?: unknown;
  source?: unknown;
  at?: unknown;
  hits?: unknown;
  roles?: unknown;
  workspacePath?: unknown;
}

/**
 * Normalizes a stored row into a full Lesson.
 *
 * Rows written before hits/roles/workspacePath existed are still on disk, so
 * every field is defaulted rather than assumed — a missing `hits` means "seen
 * once", a missing `roles` means "applies to everyone".
 */
function normalize(raw: StoredLesson): Lesson | null {
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (!text) return null;
  return {
    text,
    source: typeof raw.source === 'string' ? raw.source : 'unknown',
    at: typeof raw.at === 'string' ? raw.at : new Date(0).toISOString(),
    hits: typeof raw.hits === 'number' && raw.hits > 0 ? raw.hits : 1,
    roles: Array.isArray(raw.roles) ? raw.roles.filter((r): r is string => typeof r === 'string') : [],
    workspacePath: typeof raw.workspacePath === 'string' ? raw.workspacePath : null,
  };
}

/**
 * The team's accumulated lessons — what makes it get BETTER the more it builds,
 * instead of repeating the same mistakes every run. An agent records a lesson
 * when a run teaches something reusable, it is stored here, and later runs get
 * the relevant ones injected into the prompt of the agent they apply to. That
 * loop is the "자가 성장".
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
    const parsed = JSON.parse(row.value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((r) => normalize(r as StoredLesson))
      .filter((l): l is Lesson => l !== null);
  } catch {
    return [];
  }
}

function persist(lessons: Lesson[]): void {
  const now = new Date().toISOString();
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
      value: JSON.stringify(lessons),
      now,
    });
}

/** Cheap normalization so trivially-reworded repeats still count as the same lesson. */
function fingerprint(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.,!?;:'"()[\]{}·…]/g, '')
    .trim();
}

export interface IncomingLesson {
  text: string;
  source: string;
  roles?: string[];
}

export interface AddLessonsResult {
  /** Lessons never seen before. */
  added: number;
  /** Lessons the team already knew and has now hit again — the ones that matter. */
  reinforced: number;
}

/**
 * Records lessons from a finished stage.
 *
 * A repeat is NOT discarded (the old behaviour): it bumps `hits`, refreshes the
 * timestamp, and merges role tags. Re-learning the same thing is the strongest
 * available signal that the team is not yet acting on it, so that repeat is
 * exactly what should climb the injection ranking.
 */
export function addLessons(
  incoming: IncomingLesson[],
  workspacePath: string | null = null,
): AddLessonsResult {
  if (incoming.length === 0) return { added: 0, reinforced: 0 };

  const lessons = getLessons();
  const byPrint = new Map(lessons.map((l) => [fingerprint(l.text), l]));
  const now = new Date().toISOString();
  let added = 0;
  let reinforced = 0;

  for (const item of incoming) {
    const text = item.text.trim().slice(0, 300);
    if (!text) continue;
    const print = fingerprint(text);
    if (!print) continue;

    const roles = (item.roles ?? []).filter((r) => KNOWN_ROLES.has(r));
    const existing = byPrint.get(print);
    if (existing) {
      existing.hits += 1;
      existing.at = now;
      existing.source = item.source;
      // A lesson that started role-specific but recurs elsewhere becomes
      // general; union the tags, and an empty set stays "everyone".
      existing.roles =
        existing.roles.length === 0 || roles.length === 0
          ? []
          : [...new Set([...existing.roles, ...roles])];
      reinforced += 1;
      continue;
    }

    const lesson: Lesson = { text, source: item.source, at: now, hits: 1, roles, workspacePath };
    lessons.push(lesson);
    byPrint.set(print, lesson);
    added += 1;
  }

  if (added === 0 && reinforced === 0) return { added: 0, reinforced: 0 };

  // Evict by value, not by age alone: least-reinforced first, oldest breaking
  // ties. Blind `slice(-MAX)` used to throw away a lesson learned five times
  // just because something trivial was noted after it.
  let kept = lessons;
  if (kept.length > MAX_LESSONS) {
    kept = [...kept]
      .sort((a, b) => b.hits - a.hits || b.at.localeCompare(a.at))
      .slice(0, MAX_LESSONS);
  }
  persist(kept);
  return { added, reinforced };
}

/**
 * Pulls `- [교훈] ...` lines out of a stage's report.
 *
 * Also accepts a role tag — `- [교훈:frontend,qa] ...` — so an agent can say
 * who a lesson is for. Untagged lessons apply to everyone.
 */
export function extractLessons(text: string, source: string): IncomingLesson[] {
  const out: IncomingLesson[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*[-*]\s*\[교훈(?::([^\]]*))?\]\s*(.+)$/.exec(line);
    if (!m) continue;
    const body = m[2].trim();
    if (!body) continue;
    const roles = (m[1] ?? '')
      .split(/[,\s]+/)
      .map((r) => r.trim().toLowerCase())
      .filter((r) => KNOWN_ROLES.has(r));
    out.push({ text: body, source, roles });
  }
  return out;
}

/**
 * Picks the lessons worth spending tokens on for one agent, most valuable first.
 *
 * Order of precedence:
 * 1. lessons learned in THIS workspace (project-specific gotchas beat general advice)
 * 2. how often the lesson has been re-learned (see Lesson.hits)
 * 3. recency
 */
export function selectLessonsFor(
  role: string,
  workspacePath: string | null = null,
  limit = INJECT_COUNT,
): Lesson[] {
  const relevant = getLessons().filter((l) => l.roles.length === 0 || l.roles.includes(role));
  const sameProject = (l: Lesson) =>
    workspacePath != null && l.workspacePath === workspacePath ? 1 : 0;

  return relevant
    .sort(
      (a, b) =>
        sameProject(b) - sameProject(a) || b.hits - a.hits || b.at.localeCompare(a.at),
    )
    .slice(0, limit);
}

/**
 * The block injected into an agent's system prompt, or '' when there is
 * nothing relevant yet. Every stage gets this now — previously only the PM
 * did, which meant the engineers who actually make the mistakes never saw
 * what the team had already learned.
 */
export function renderLessonsForPrompt(
  role: string,
  workspacePath: string | null = null,
): string {
  const picked = selectLessonsFor(role, workspacePath);
  if (picked.length === 0) return '';

  const lines = picked.map((l) => {
    // Surface the repeat count: "this bit us 3 times" carries weight that a
    // flat bullet does not.
    const weight = l.hits > 1 ? ` (${l.hits}번 반복된 교훈)` : '';
    const scope = l.workspacePath === workspacePath && workspacePath != null ? ' [이 프로젝트]' : '';
    return `- ${l.text}${weight}${scope}`;
  });

  return [
    '## 팀이 지난 작업들에서 얻은 교훈',
    '아래는 이 팀이 이전 작업에서 실제로 배운 것들이다. 같은 실수를 반복하지 마라.',
    '"N번 반복된 교훈"은 팀이 계속 놓치고 있는 것이니 특히 주의할 것.',
    '',
    ...lines,
  ].join('\n');
}
