import type { Artifact, ArtifactType, DiffPayload, ReviewComment } from '@aiteam/shared';

/**
 * M56-②: the pure half of "바뀐 코드" — reading a run's git patches into
 * files and numbered lines, and the owner's line comments. No React here, so
 * node:test can cover it.
 */

/** Artifact types whose payload is a git diff (same set as TeamChat and the server). */
export const CODE_ARTIFACT_TYPES: ReadonlySet<ArtifactType> = new Set<ArtifactType>(['diff', 'ui-diff', 'rework', 'test-fix']);

// --- colouring (shared with TeamChat's DiffView) ------------------------------

export type DiffTone = 'add' | 'del' | 'hunk' | 'meta' | 'ctx' | 'note';

/** How one raw patch line reads: TeamChat colours a whole patch with this. */
export function rawLineTone(line: string): DiffTone {
  if (line.startsWith('+') && !line.startsWith('+++')) return 'add';
  if (line.startsWith('-') && !line.startsWith('---')) return 'del';
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('diff ') || line.startsWith('+++') || line.startsWith('---')) return 'meta';
  return 'ctx';
}

export const DIFF_TONE_STYLE: Record<DiffTone, { color: string; background?: string }> = {
  add: { color: 'var(--ok)', background: 'var(--ok-dim)' },
  del: { color: 'var(--danger)', background: 'var(--danger-dim)' },
  hunk: { color: 'var(--accent-hi)' },
  meta: { color: 'var(--text-4)' },
  ctx: { color: 'var(--text-3)' },
  note: { color: 'var(--text-4)' },
};

// --- parsing --------------------------------------------------------------------

export type DiffRowKind = 'add' | 'del' | 'ctx' | 'hunk' | 'note';

export interface DiffRow {
  kind: DiffRowKind;
  /** The line without its +/-/space prefix (the whole line for hunk/note rows). */
  text: string;
  /** Line number in the file before the change — for 'del' and 'ctx'. */
  oldLine: number | null;
  /** Line number in the file after the change — for 'add' and 'ctx'. */
  newLine: number | null;
}

export interface DiffFile {
  /** As `git diff --name-only` (and so `filesChanged`) writes it. */
  path: string;
  /** The previous path, for a rename. */
  oldPath: string | null;
  change: 'added' | 'deleted' | 'renamed' | 'modified';
  binary: boolean;
  rows: DiffRow[];
  added: number;
  removed: number;
}

/**
 * Strips git's a/ or b/ prefix. A quoted path ("a/\355\225\234.ts", git's
 * quoting of unusual names) stays quoted, because `--name-only` — where
 * filesChanged comes from — quotes it the same way.
 */
function stripSide(token: string, side: 'a/' | 'b/'): string {
  const t = token.replace(/\t$/, '');
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    const inner = t.slice(1, -1);
    return inner.startsWith(side) ? `"${inner.slice(2)}"` : t;
  }
  return t.startsWith(side) ? t.slice(2) : t;
}

/** The b/ path from `diff --git a/X b/X`. Same path twice is split in the middle, so a " b/" inside a name can't fool it. */
function headerPath(rest: string): string {
  const quoted = /^"a\/(.*)" "b\/(.*)"$/.exec(rest);
  if (quoted) return `"${quoted[2]}"`;
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest.startsWith('a/') && rest.slice(half, half + 3) === ' b/' && rest.slice(2, half) === rest.slice(half + 3)) {
    return rest.slice(half + 3);
  }
  const loose = /^a\/(.*?) b\/(.*)$/.exec(rest);
  return loose ? loose[2] : rest;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * A unified git patch → one entry per file, every line numbered on the side
 * it belongs to. Tolerates the storage cap's cut (a patch that stops mid-hunk
 * and ends with a note): whatever is left over becomes a 'note' row.
 */
export function parseUnifiedDiff(patch: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let inHeader = false;
  let oldNo = 0;
  let newNo = 0;
  let oldLeft = 0;
  let newLeft = 0;

  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = {
        path: headerPath(line.slice('diff --git '.length)),
        oldPath: null,
        change: 'modified',
        binary: false,
        rows: [],
        added: 0,
        removed: 0,
      };
      files.push(file);
      inHeader = true;
      oldLeft = newLeft = 0;
      continue;
    }
    if (!file) continue;

    const inHunk = oldLeft > 0 || newLeft > 0;
    if (inHunk) {
      const sign = line[0];
      if (sign === '+' && newLeft > 0) {
        file.rows.push({ kind: 'add', text: line.slice(1), oldLine: null, newLine: newNo++ });
        file.added++;
        newLeft--;
        continue;
      }
      if (sign === '-' && oldLeft > 0) {
        file.rows.push({ kind: 'del', text: line.slice(1), oldLine: oldNo++, newLine: null });
        file.removed++;
        oldLeft--;
        continue;
      }
      // git writes a blank context line as ' '. A bare '' inside a hunk is
      // the storage cap's cut ("\n\n… 너무 커서"), not a line of the file.
      if (sign === ' ' && oldLeft > 0 && newLeft > 0) {
        file.rows.push({ kind: 'ctx', text: line.slice(1), oldLine: oldNo++, newLine: newNo++ });
        oldLeft--;
        newLeft--;
        continue;
      }
      if (sign === '\\') {
        file.rows.push({ kind: 'note', text: line, oldLine: null, newLine: null });
        continue;
      }
      // Anything else means the hunk was cut short (the storage cap).
      oldLeft = newLeft = 0;
    }

    const hunk = HUNK.exec(line);
    if (hunk) {
      inHeader = false;
      oldNo = Number(hunk[1]);
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newNo = Number(hunk[3]);
      newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      file.rows.push({ kind: 'hunk', text: line, oldLine: null, newLine: null });
      continue;
    }

    if (inHeader) {
      if (line.startsWith('new file mode')) file.change = 'added';
      else if (line.startsWith('deleted file mode')) file.change = 'deleted';
      else if (line.startsWith('rename from ')) {
        file.change = 'renamed';
        file.oldPath = line.slice('rename from '.length);
      } else if (line.startsWith('rename to ')) file.path = line.slice('rename to '.length);
      else if (line.startsWith('Binary files ')) file.binary = true;
      else if (line === '--- /dev/null') file.change = 'added';
      else if (line.startsWith('+++ ')) {
        const p = line.slice(4);
        if (p === '/dev/null') file.change = 'deleted';
        else file.path = stripSide(p, 'b/');
      }
      continue;
    }

    if (line === '') continue;
    file.rows.push({ kind: 'note', text: line, oldLine: null, newLine: null });
  }
  return files;
}

// --- one run, every code stage ---------------------------------------------------

/** One code stage's change to one file. */
export interface ReviewPart {
  artifactId: string;
  type: ArtifactType;
  producedBy: string;
  /** Null when the stage changed the file but its patch didn't keep the body (size cap). */
  diff: DiffFile | null;
}

export interface ReviewFile {
  path: string;
  /** In the order the stages ran — a later 'rework' can touch the same file again. */
  parts: ReviewPart[];
  added: number;
  removed: number;
  /** Listed in some stage's filesChanged — the only files the server takes comments on. */
  commentable: boolean;
}

/**
 * Every file the run's code stages changed, merged: one entry per path, with
 * each stage's diff of it kept as its own part. Their line numbers are each
 * relative to that stage's result, so they are shown apart, not stitched.
 */
export function reviewFilesOf(artifacts: readonly Artifact[]): ReviewFile[] {
  const code = artifacts
    .map((a, i) => ({ a, i }))
    .filter(({ a }) => CODE_ARTIFACT_TYPES.has(a.type))
    .sort((x, y) => x.a.createdAt.localeCompare(y.a.createdAt) || x.i - y.i)
    .map(({ a }) => a);

  const byPath = new Map<string, ReviewFile>();
  const entry = (path: string): ReviewFile => {
    let f = byPath.get(path);
    if (!f) {
      f = { path, parts: [], added: 0, removed: 0, commentable: false };
      byPath.set(path, f);
    }
    return f;
  };

  for (const a of code) {
    const payload = (a.payload ?? {}) as Partial<DiffPayload>;
    const changed = Array.isArray(payload.filesChanged) ? payload.filesChanged : [];
    const parsed = typeof payload.patch === 'string' ? parseUnifiedDiff(payload.patch) : [];
    const seen = new Set<string>();
    for (const d of parsed) {
      const f = entry(d.path);
      f.parts.push({ artifactId: a.id, type: a.type, producedBy: a.producedBy, diff: d });
      f.added += d.added;
      f.removed += d.removed;
      seen.add(d.path);
    }
    for (const path of changed) {
      const f = entry(path);
      f.commentable = true;
      if (!seen.has(path)) f.parts.push({ artifactId: a.id, type: a.type, producedBy: a.producedBy, diff: null });
    }
  }
  return [...byPath.values()];
}

// --- comments --------------------------------------------------------------------

/** A comment the owner is still writing up — kept per run in the review store. */
export interface DraftComment {
  /** commentKey(): one comment per line of one stage's diff. */
  key: string;
  artifactId: string;
  file: string;
  line: number;
  side: 'new' | 'old';
  lineText: string;
  text: string;
}

export function commentKey(artifactId: string, file: string, side: 'new' | 'old', line: number): string {
  return `${artifactId}\u0000${file}\u0000${side}\u0000${line}`;
}

/** Where a comment on this row points: the new file's line, or the old one's for a removed line. */
export function rowTarget(row: DiffRow): { side: 'new' | 'old'; line: number } | null {
  if ((row.kind === 'add' || row.kind === 'ctx') && row.newLine != null) return { side: 'new', line: row.newLine };
  if (row.kind === 'del' && row.oldLine != null) return { side: 'old', line: row.oldLine };
  return null;
}

/** Adds or replaces (same key) a comment; an empty text removes it. */
export function upsertDraft(list: readonly DraftComment[], draft: DraftComment): DraftComment[] {
  const text = draft.text.trim();
  const rest = list.filter((c) => c.key !== draft.key);
  if (!text) return rest;
  const i = list.findIndex((c) => c.key === draft.key);
  const next = { ...draft, text };
  if (i === -1) return [...rest, next];
  return [...list.slice(0, i), next, ...list.slice(i + 1)];
}

/** What the server takes: the drafts without their UI keys. */
export function toRequestComments(drafts: readonly DraftComment[]): ReviewComment[] {
  return drafts.map(({ file, line, side, lineText, text }) => ({ file, line, side, lineText, text: text.trim() }));
}

/** Drafts read back from localStorage — anything that isn't one is dropped, not trusted. */
export function readDrafts(raw: string | null): DraftComment[] {
  if (!raw) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  return value.filter(
    (c): c is DraftComment =>
      !!c &&
      typeof c === 'object' &&
      typeof c.key === 'string' &&
      typeof c.artifactId === 'string' &&
      typeof c.file === 'string' &&
      Number.isInteger(c.line) &&
      c.line > 0 &&
      (c.side === 'new' || c.side === 'old') &&
      typeof c.lineText === 'string' &&
      typeof c.text === 'string' &&
      c.text.trim() !== '',
  );
}

export const reviewStorageKey = (runId: string) => `aiteam:review-comments:${runId}`;
