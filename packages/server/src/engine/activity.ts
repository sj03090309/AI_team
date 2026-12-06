import { homedir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import type { ActivityKind } from '@aiteam/shared';
import { insertActivity } from '../db/activity.js';
import { broadcast } from '../ws/hub.js';

/**
 * M55 ③ — the live "what is the team touching right now" log.
 *
 * Both engines turn their tool calls into the same small entries here: what
 * kind of thing (read / edit / run ...) and on what (a file, a command, a
 * search). Entries are stored, broadcast over the WebSocket, and shown on the
 * dashboard — so everything in `target` is something the owner's screen, the
 * database and the logs will hold. It is cut short and scrubbed of anything
 * that looks like a credential before it goes anywhere.
 */

/** Longest `target` kept. */
export const TARGET_MAX_CHARS = 160;

/** Raw input is cut here before scrubbing, so a pasted megabyte of script costs nothing. */
const RAW_MAX_CHARS = 2000;

const SECRET_MASK = '***';

/** Names that mean "the value next to me is a secret" in `--flag=value` and `name=value`. */
const SECRET_WORDS = '(?:token|secret|key|pass(?:word|wd)?|auth|credential|cookie)';

const SCRUBBERS: Array<[RegExp, string]> = [
  // `NAME=value` env assignments (NAME in capitals), whatever the value is.
  [/(?<![\w-])([A-Z_][A-Z0-9_]*)=("[^"]*"|'[^']*'|[^\s"']+)/g, `$1=${SECRET_MASK}`],
  // `apiToken=value`, `password=value`, `?key=value` — a secret-sounding name in any case.
  [new RegExp(`(?<![\\w-])(\\w*${SECRET_WORDS}\\w*)=("[^"]*"|'[^']*'|[^\\s"']+)`, 'gi'), `$1=${SECRET_MASK}`],
  // `--api-key=value`
  [new RegExp(`(--[\\w-]*${SECRET_WORDS}[\\w-]*)=("[^"]*"|'[^']*'|[^\\s"']+)`, 'gi'), `$1=${SECRET_MASK}`],
  // `Authorization: Bearer abc…`
  [/\bBearer\s+[^\s"']+/gi, `Bearer ${SECRET_MASK}`],
  // Provider tokens: sk-…, ghp_/gho_/ghu_/ghs_/ghr_…, github_pat_…
  [/\bsk-[A-Za-z0-9_-]{8,}/g, SECRET_MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, SECRET_MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, SECRET_MASK],
  // Long hex runs (keys, digests). A 40-character git SHA is caught too — an
  // honest trade: a hidden SHA costs a little; a leaked key costs a lot.
  [/(?<![A-Za-z0-9])[0-9a-fA-F]{32,}(?![A-Za-z0-9])/g, SECRET_MASK],
];

/**
 * Long base64-looking tokens: 32+ characters of [A-Za-z0-9+_-], with a digit and
 * both letter cases in them. `/` is left out of the alphabet on purpose, so a
 * deep path like `packages/server/src/orchestrator/pipeline` is never mistaken
 * for one; so is a long plain identifier, which lacks the digit.
 */
const BASE64_RUN = /(?<![A-Za-z0-9+_-])[A-Za-z0-9+_-]{32,}={0,2}(?![A-Za-z0-9+_-])/g;

function looksRandom(token: string): boolean {
  return /[0-9]/.test(token) && /[a-z]/.test(token) && /[A-Z]/.test(token);
}

/**
 * Makes `raw` safe and short enough to show: one line, credentials masked,
 * at most TARGET_MAX_CHARS long. Scrubs before truncating, so a secret cut in
 * half by the limit can never leave its first half on screen.
 */
export function scrubTarget(raw: string): string {
  let s = raw.slice(0, RAW_MAX_CHARS).replace(/[\u0000-\u001f\u007f]+/g, ' ');
  for (const [pattern, replacement] of SCRUBBERS) s = s.replace(pattern, replacement);
  s = s.replace(BASE64_RUN, (token) => (looksRandom(token) ? SECRET_MASK : token));
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > TARGET_MAX_CHARS ? `${s.slice(0, TARGET_MAX_CHARS - 1)}…` : s;
}

/** A file path as the owner would write it: relative to the stage's folder, `~` for home when outside it. */
export function displayPath(p: string, cwd: string): string {
  const abs = isAbsolute(p) ? p : resolve(cwd, p);
  const rel = relative(cwd, abs);
  if (rel === '') return '.';
  if (!rel.startsWith('..') && !isAbsolute(rel)) return rel;
  const home = homedir();
  return abs === home || abs.startsWith(`${home}/`) ? `~${abs.slice(home.length)}` : abs;
}

export interface ToolActivity {
  kind: ActivityKind;
  target: string;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * Maps one Claude tool call onto an activity entry. Returns null only for a
 * call with nothing worth showing; an unknown tool is still shown as `other`.
 */
export function describeToolUse(name: string, input: unknown, cwd: string): ToolActivity | null {
  const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const path = (key: string): string => {
    const p = str(args[key]);
    return p ? scrubTarget(displayPath(p, cwd)) : name;
  };
  switch (name) {
    case 'Read':
      return { kind: 'read', target: path('file_path') };
    case 'NotebookRead':
      return { kind: 'read', target: path('notebook_path') };
    case 'Edit':
    case 'MultiEdit':
      return { kind: 'edit', target: path('file_path') };
    case 'NotebookEdit':
      return { kind: 'edit', target: path('notebook_path') };
    case 'Write':
      return { kind: 'write', target: path('file_path') };
    case 'Bash':
      return { kind: 'run', target: scrubTarget(str(args.command) ?? name) };
    case 'Grep':
    case 'Glob':
      return { kind: 'search', target: scrubTarget(str(args.pattern) ?? name) };
    case 'WebSearch':
      return { kind: 'search', target: scrubTarget(str(args.query) ?? name) };
    case 'WebFetch':
      return { kind: 'search', target: scrubTarget(str(args.url) ?? name) };
    default:
      return { kind: 'other', target: scrubTarget(name) };
  }
}

export interface ActivityContext {
  runId: string;
  stage: string;
  /** Which teammate is acting. Without it nothing is recorded (side calls like the assistant have no run to show). */
  role?: string;
  cwd: string;
}

let lastWarnAt = 0;

/**
 * Stores and broadcasts one entry. Never throws and never waits on anything
 * but one small local write: the log is a window onto the work, and must not
 * be able to stop or slow it. A failure is logged — at most once a minute, so
 * a broken table is findable in the morning without flooding the log.
 */
export function recordActivity(ctx: ActivityContext, activity: ToolActivity): void {
  if (!ctx.role || !activity.target) return;
  try {
    const entry = insertActivity({
      runId: ctx.runId,
      stage: ctx.stage,
      role: ctx.role,
      kind: activity.kind,
      target: activity.target,
    });
    broadcast({ type: 'activity', entry });
  } catch (err) {
    const now = Date.now();
    if (now - lastWarnAt > 60_000) {
      lastWarnAt = now;
      console.warn(`[activity] 작업 기록을 남기지 못했어요 (${err instanceof Error ? err.message : String(err)})`);
    }
  }
}

/** Claude: one `tool_use` block of an assistant message. */
export function recordToolUse(ctx: ActivityContext, name: string, input: unknown): void {
  if (!ctx.role) return;
  try {
    const activity = describeToolUse(name, input, ctx.cwd);
    if (activity) recordActivity(ctx, activity);
  } catch (err) {
    console.warn(`[activity] 도구 호출을 해석하지 못했어요 (${err instanceof Error ? err.message : String(err)})`);
  }
}

/** The subset of a Codex item the log reads (see CodexEvent in codex-agent.ts). */
export interface CodexItemLike {
  type: string;
  id?: string;
  command?: string;
  query?: string;
  changes?: Array<{ path: string; kind: string }>;
}

/**
 * Codex: a command it ran, a file it changed, or a search it made. Returns how
 * many entries were recorded. The caller dedupes by item id, because a command
 * is announced when it starts and again when it ends.
 */
export function recordCodexItem(ctx: ActivityContext, item: CodexItemLike): number {
  if (!ctx.role) return 0;
  try {
    if (item.type === 'command_execution' && item.command) {
      recordActivity(ctx, { kind: 'run', target: scrubTarget(item.command) });
      return 1;
    }
    if (item.type === 'web_search' && item.query) {
      recordActivity(ctx, { kind: 'search', target: scrubTarget(item.query) });
      return 1;
    }
    if (item.type === 'file_change' && Array.isArray(item.changes)) {
      let n = 0;
      for (const change of item.changes.slice(0, 20)) {
        const target = scrubTarget(displayPath(change.path, ctx.cwd));
        if (change.kind === 'add') recordActivity(ctx, { kind: 'write', target });
        else if (change.kind === 'delete') recordActivity(ctx, { kind: 'other', target: scrubTarget(`삭제: ${displayPath(change.path, ctx.cwd)}`) });
        else recordActivity(ctx, { kind: 'edit', target });
        n++;
      }
      return n;
    }
  } catch (err) {
    console.warn(`[activity] Codex 기록을 해석하지 못했어요 (${err instanceof Error ? err.message : String(err)})`);
  }
  return 0;
}
