import { defaultUsageYieldSettings, usageYieldSettingsSchema, type UsageYieldSettings } from '@aiteam/shared';
import type { DemoState } from './state';

/**
 * 내 몫 남기기 in the demo (M59): the defaults (off), editable and kept for
 * the session. Beside the demo state rather than in it, like the phone settings.
 */

const saved = new WeakMap<DemoState, UsageYieldSettings>();

type Reply = { status: number; body: unknown };

export function demoGetUsageYield(state: DemoState): Reply {
  return { status: 200, body: saved.get(state) ?? defaultUsageYieldSettings() };
}

export function demoPutUsageYield(state: DemoState, body: unknown): Reply {
  const parsed = usageYieldSettingsSchema.safeParse(body);
  if (!parsed.success) return { status: 400, body: { error: parsed.error.issues[0]?.message ?? '설정을 읽지 못했어요' } };
  saved.set(state, parsed.data);
  return { status: 200, body: parsed.data };
}
