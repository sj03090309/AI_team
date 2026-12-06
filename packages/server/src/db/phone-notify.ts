import { createHash, randomBytes } from 'node:crypto';
import {
  DEFAULT_PHONE_NOTIFY_SETTINGS,
  PHONE_NOTIFY_EVENTS,
  phoneNotifySettingsSchema,
  type PhoneNotifyEvent,
  type PhoneNotifySettings,
} from '@aiteam/shared';
import { getDb } from './index.js';

/**
 * M56-⑪ storage: the owner's ntfy settings (one JSON row) and the one-time
 * tokens behind the phone's action buttons.
 */

/** What a phone button may do. Nothing else is ever reachable without the dashboard. */
export type PhoneAction = 'approve-plan' | 'retry';

/** How long a phone button keeps working. */
export const PHONE_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

/** The moments the panel offered before M59. Settings saved back then never saw the newer ones. */
const FIRST_EVENTS: readonly PhoneNotifyEvent[] = ['done', 'needs-review', 'failed', 'plan-approval', 'auth-problem'];

/**
 * A moment added after the owner last saved (M59: a teammate's question) is
 * on for them — they turned alerts on for everything that existed, and never
 * had the chance to tick this one. What they did see and untick stays off.
 * `knownEvents` is stored with every save for exactly this.
 */
function withNewerEvents(stored: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(stored.events)) return stored;
  const known = Array.isArray(stored.knownEvents) ? (stored.knownEvents as unknown[]) : FIRST_EVENTS;
  const added = PHONE_NOTIFY_EVENTS.filter((e) => !known.includes(e));
  return added.length === 0 ? stored : { ...stored, events: [...(stored.events as unknown[]), ...added] };
}

export function getPhoneNotifySettings(): PhoneNotifySettings {
  const row = getDb().prepare('SELECT json FROM phone_notify_settings WHERE id = 1').get() as { json: string } | undefined;
  if (!row) return { ...DEFAULT_PHONE_NOTIFY_SETTINGS, events: [...DEFAULT_PHONE_NOTIFY_SETTINGS.events] };
  try {
    const stored = withNewerEvents(JSON.parse(row.json) as Record<string, unknown>);
    const parsed = phoneNotifySettingsSchema.safeParse({ ...DEFAULT_PHONE_NOTIFY_SETTINGS, ...stored });
    if (parsed.success) return parsed.data;
  } catch {
    // fall through — a broken row reads as "not set up", never as an error page
  }
  return { ...DEFAULT_PHONE_NOTIFY_SETTINGS, events: [...DEFAULT_PHONE_NOTIFY_SETTINGS.events] };
}

/** Stores already-validated settings, with the moments the owner could choose from at the time. */
export function savePhoneNotifySettings(settings: PhoneNotifySettings): void {
  getDb()
    .prepare(
      `INSERT INTO phone_notify_settings (id, json, updated_at) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
    )
    .run(JSON.stringify({ ...settings, knownEvents: [...PHONE_NOTIFY_EVENTS] }), new Date().toISOString());
}

const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

/** 32 random bytes, base64url (43 chars). Only the hash is kept. */
export function createPhoneActionToken(taskId: string, action: PhoneAction, now = Date.now()): string {
  const token = randomBytes(32).toString('base64url');
  const db = getDb();
  // Old tokens are worthless; drop them while we are here.
  db.prepare('DELETE FROM phone_action_tokens WHERE expires_at < ?').run(new Date(now).toISOString());
  db.prepare(
    'INSERT INTO phone_action_tokens (token_hash, task_id, action, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
  ).run(hashToken(token), taskId, action, new Date(now).toISOString(), new Date(now + PHONE_TOKEN_TTL_MS).toISOString());
  return token;
}

export type ConsumeResult =
  | { ok: true; taskId: string; action: PhoneAction }
  | { ok: false; reason: 'unknown' | 'used' | 'expired' };

/**
 * Spends a token: marks it used and returns what it was for. Check and mark
 * are one transaction, so two taps (or a replay) can never both act.
 */
export function consumePhoneActionToken(token: string, now = Date.now()): ConsumeResult {
  const db = getDb();
  return db.transaction((): ConsumeResult => {
    const row = db
      .prepare('SELECT task_id, action, expires_at, used_at FROM phone_action_tokens WHERE token_hash = ?')
      .get(hashToken(token)) as { task_id: string; action: string; expires_at: string; used_at: string | null } | undefined;
    if (!row) return { ok: false, reason: 'unknown' };
    if (row.used_at) return { ok: false, reason: 'used' };
    if (Date.parse(row.expires_at) <= now) return { ok: false, reason: 'expired' };
    db.prepare('UPDATE phone_action_tokens SET used_at = ? WHERE token_hash = ?').run(new Date(now).toISOString(), hashToken(token));
    if (row.action !== 'approve-plan' && row.action !== 'retry') return { ok: false, reason: 'unknown' };
    return { ok: true, taskId: row.task_id, action: row.action };
  })();
}
