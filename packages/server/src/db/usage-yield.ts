import { defaultUsageYieldSettings, usageYieldSettingsSchema, type UsageYieldSettings } from '@aiteam/shared';
import { getDb } from './index.js';

/** M59 storage: the owner's 사용량 양보 hours and threshold, one JSON row (same shape as phone_notify_settings). */

export function getUsageYieldSettings(): UsageYieldSettings {
  const row = getDb().prepare('SELECT json FROM usage_yield_settings WHERE id = 1').get() as { json: string } | undefined;
  if (!row) return defaultUsageYieldSettings();
  try {
    const parsed = usageYieldSettingsSchema.safeParse(JSON.parse(row.json));
    if (parsed.success) return parsed.data;
  } catch {
    // fall through — a broken row reads as "never set up", which is off
  }
  return defaultUsageYieldSettings();
}

/** Stores already-validated settings. */
export function saveUsageYieldSettings(settings: UsageYieldSettings): void {
  getDb()
    .prepare(
      `INSERT INTO usage_yield_settings (id, json, updated_at) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
    )
    .run(JSON.stringify(settings), new Date().toISOString());
}
