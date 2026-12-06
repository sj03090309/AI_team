import type { PhoneNotifyEvent, PhoneNotifySettings, PhoneNotifyTestResult } from '@aiteam/shared';
import { createPhoneActionToken, getPhoneNotifySettings, type PhoneAction } from '../db/phone-notify.js';

/**
 * Phone push through ntfy (M56-⑪). Desktop notifications only reach someone
 * sitting at the Mac; overnight the owner is not. ntfy is free and needs no
 * account — the phone app subscribes to a topic, and whoever knows the topic
 * can read it, which is why the panel generates a hard-to-guess one.
 *
 * Fire-and-forget like notifyDesktop: a push failing is never a reason to
 * disturb the run that triggered it.
 */

/** AITEAM_PHONE_NOTIFY=0 turns sending off (tests, verify servers). Read per call so tests can flip it. */
export function phoneSendingDisabled(): boolean {
  return process.env.AITEAM_PHONE_NOTIFY === '0';
}

const TIMEOUT_MS = 8_000;

/** ntfy priority (1 min … 5 max) and emoji tags per moment. */
const STYLE: Record<PhoneNotifyEvent, { priority: number; tags: string[] }> = {
  done: { priority: 3, tags: ['white_check_mark'] },
  'needs-review': { priority: 3, tags: ['eyes'] },
  failed: { priority: 4, tags: ['x'] },
  'plan-approval': { priority: 4, tags: ['memo'] },
  // M59: a teammate waits a few minutes for the answer — loud enough to be seen in time.
  question: { priority: 4, tags: ['question'] },
  'auth-problem': { priority: 5, tags: ['key'] },
};

/**
 * The one button each moment may carry. Only actions the dashboard already
 * offers for that state: approving a held plan, and 다시 시도 on failed /
 * needs-review (POST /api/tasks/:id/retry accepts exactly those).
 */
const BUTTON: Partial<Record<PhoneNotifyEvent, { action: PhoneAction; label: string }>> = {
  'plan-approval': { action: 'approve-plan', label: '계획 승인' },
  failed: { action: 'retry', label: '다시 시도' },
  'needs-review': { action: 'retry', label: '다시 시도' },
};

export interface PhonePush {
  event: PhoneNotifyEvent;
  title: string;
  message: string;
  taskId?: string | null;
}

/** ntfy's JSON publish body (POST to the server root). */
export interface NtfyMessage {
  topic: string;
  title: string;
  message: string;
  priority: number;
  tags: string[];
  click?: string;
  actions?: Array<{ action: 'http'; label: string; url: string; method: 'POST'; clear: boolean }>;
}

/**
 * Builds what goes to ntfy. Pure except for `makeToken`, which mints the
 * single-use token behind an action button — called only when a button is
 * actually attached, so plain pushes leave nothing in the DB.
 */
export function buildNtfyMessage(
  settings: PhoneNotifySettings,
  push: PhonePush,
  makeToken: (taskId: string, action: PhoneAction) => string,
): NtfyMessage {
  const style = STYLE[push.event];
  const msg: NtfyMessage = {
    topic: settings.topic,
    title: push.title.slice(0, 120),
    message: push.message.slice(0, 1000),
    priority: style.priority,
    tags: style.tags,
  };
  if (settings.dashboardUrl) {
    msg.click = settings.dashboardUrl;
    const button = BUTTON[push.event];
    if (button && push.taskId) {
      const token = makeToken(push.taskId, button.action);
      msg.actions = [
        { action: 'http', label: button.label, url: `${settings.dashboardUrl}/api/phone/act/${token}`, method: 'POST', clear: true },
      ];
    }
  }
  return msg;
}

/** Sends one message. Never throws; says in Korean what went wrong. */
export async function publishNtfy(
  serverUrl: string,
  message: NtfyMessage,
  fetchImpl: typeof fetch = fetch,
): Promise<PhoneNotifyTestResult> {
  try {
    const res = await fetchImpl(serverUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, message: `알림 서버가 거절했어요 (HTTP ${res.status})` };
    return { ok: true, message: '보냈어요. 휴대폰에 알림이 왔는지 확인해 보세요.' };
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      return { ok: false, message: `알림 서버가 ${TIMEOUT_MS / 1000}초 안에 답하지 않았어요` };
    }
    return { ok: false, message: `알림 서버에 연결하지 못했어요 — 주소를 확인해 주세요 (${err instanceof Error ? err.message : String(err)})` };
  }
}

/**
 * Sends `push` if the owner turned phone alerts on for this kind of moment.
 * Resolves (never rejects) when done; callers do not wait for it.
 */
export async function notifyPhone(push: PhonePush, fetchImpl: typeof fetch = fetch): Promise<void> {
  try {
    if (phoneSendingDisabled()) return;
    const settings = getPhoneNotifySettings();
    if (!settings.enabled || !settings.topic || !settings.events.includes(push.event)) return;
    const message = buildNtfyMessage(settings, push, createPhoneActionToken);
    const result = await publishNtfy(settings.serverUrl, message, fetchImpl);
    if (!result.ok) console.warn(`[notify] 휴대폰 알림 실패: ${result.message}`);
  } catch (err) {
    console.warn(`[notify] 휴대폰 알림 실패: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** POST /api/phone-notify/test — uses the saved settings, on or off (so it can be tried before turning on). */
export async function sendTestPush(fetchImpl: typeof fetch = fetch): Promise<PhoneNotifyTestResult> {
  if (phoneSendingDisabled()) {
    return { ok: false, message: '이 서버에서는 휴대폰 알림 보내기가 꺼져 있어요 (AITEAM_PHONE_NOTIFY=0)' };
  }
  const settings = getPhoneNotifySettings();
  if (!settings.topic) return { ok: false, message: '먼저 주제를 정하고 저장해 주세요' };
  return publishNtfy(
    settings.serverUrl,
    {
      topic: settings.topic,
      title: '나의 AI 개발팀',
      message: '시험 알림이에요. 이게 보이면 준비 끝이에요 👍',
      priority: 3,
      tags: ['bell'],
      ...(settings.dashboardUrl ? { click: settings.dashboardUrl } : {}),
    },
    fetchImpl,
  );
}
