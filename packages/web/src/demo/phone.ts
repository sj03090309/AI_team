import {
  DEFAULT_PHONE_NOTIFY_SETTINGS,
  phoneNotifySettingsSchema,
  type PhoneNotifyInfo,
  type PhoneNotifySettings,
  type PhoneNotifyTestResult,
} from '@aiteam/shared';
import type { DemoState } from './state';

/**
 * 휴대폰 알림 in the demo (M56-⑪): an example setup, switched off, that the
 * panel can edit and save; the test button answers without any network.
 * Kept beside the demo state (not in it) so the fixture stays untouched.
 */

const EXAMPLE: PhoneNotifySettings = {
  ...DEFAULT_PHONE_NOTIFY_SETTINGS,
  enabled: false,
  topic: 'aiteam-demo7k2m9xq4w8re',
  dashboardUrl: 'http://192.168.0.10:8787',
};

const saved = new WeakMap<DemoState, PhoneNotifySettings>();

function infoOf(state: DemoState): PhoneNotifyInfo {
  return {
    settings: saved.get(state) ?? { ...EXAMPLE, events: [...EXAMPLE.events] },
    sendingDisabled: false,
    lanOpen: false,
    suggestedDashboardUrls: ['http://192.168.0.10:8787'],
  };
}

type Reply = { status: number; body: unknown };

export function demoGetPhoneNotify(state: DemoState): Reply {
  return { status: 200, body: infoOf(state) };
}

export function demoPutPhoneNotify(state: DemoState, body: unknown): Reply {
  const parsed = phoneNotifySettingsSchema.safeParse(body);
  if (!parsed.success) return { status: 400, body: { error: parsed.error.issues[0]?.message ?? '설정을 읽지 못했어요' } };
  saved.set(state, parsed.data);
  return { status: 200, body: infoOf(state) };
}

export function demoTestPhoneNotify(): Reply {
  const body: PhoneNotifyTestResult = { ok: true, message: '데모라서 실제로 보내지는 않았어요. 진짜 화면에서는 휴대폰에 알림이 와요.' };
  return { status: 200, body };
}
