import {
  DEFAULT_NTFY_SERVER,
  PHONE_NOTIFY_EVENTS,
  isValidPhoneTopic,
  normalizeHttpUrl,
  type PhoneNotifyEvent,
  type PhoneNotifySettings,
} from '@aiteam/shared';

/**
 * The 휴대폰 알림 panel's logic (M56-⑪), kept out of the component so it can
 * be tested without a browser. The server checks everything again on save;
 * this only lets the panel say what is wrong before the round trip.
 */

export type PhoneFormErrors = Partial<Record<'topic' | 'serverUrl' | 'dashboardUrl', string>>;

export function phoneFormErrors(form: PhoneNotifySettings): PhoneFormErrors {
  const errors: PhoneFormErrors = {};
  const topic = form.topic.trim();
  if (topic && !isValidPhoneTopic(topic)) errors.topic = '영문·숫자·-·_로 8~64자로 적어 주세요';
  else if (!topic && form.enabled) errors.topic = '알림을 켜려면 주제를 정해 주세요';
  if (!normalizeHttpUrl(form.serverUrl)) errors.serverUrl = 'http:// 또는 https://로 시작하는 주소를 적어 주세요';
  if (form.dashboardUrl.trim() && !normalizeHttpUrl(form.dashboardUrl)) {
    errors.dashboardUrl = '예: http://192.168.0.10:8787 처럼 적어 주세요';
  }
  return errors;
}

/** Turns one event on or off, keeping the panel's order. */
export function toggleEvent(events: readonly PhoneNotifyEvent[], event: PhoneNotifyEvent): PhoneNotifyEvent[] {
  const next = events.includes(event) ? events.filter((e) => e !== event) : [...events, event];
  return PHONE_NOTIFY_EVENTS.filter((e) => next.includes(e));
}

/** Compares as the server would store it (trimmed, no trailing slash). */
export function samePhoneSettings(a: PhoneNotifySettings, b: PhoneNotifySettings): boolean {
  const norm = (s: PhoneNotifySettings) =>
    JSON.stringify([
      s.enabled,
      normalizeHttpUrl(s.serverUrl) || s.serverUrl.trim(),
      s.topic.trim(),
      normalizeHttpUrl(s.dashboardUrl) || s.dashboardUrl.trim(),
      PHONE_NOTIFY_EVENTS.filter((e) => s.events.includes(e)),
    ]);
  return norm(a) === norm(b);
}

/** What step 2 tells the owner to type into the ntfy app. */
export function subscribeHint(form: PhoneNotifySettings): string {
  const topic = form.topic.trim() || '(주제를 먼저 정해 주세요)';
  const server = normalizeHttpUrl(form.serverUrl);
  if (!server || server === DEFAULT_NTFY_SERVER) return `앱에서 + 를 누르고 주제에 「${topic}」를 적어요.`;
  return `앱에서 + 를 누르고 주제에 「${topic}」를 적은 뒤, "다른 서버 사용"을 켜고 ${server} 를 적어요.`;
}

/** Addresses offered under the dashboard field, minus the one already typed. */
export function dashboardSuggestions(suggested: readonly string[], current: string): string[] {
  const now = normalizeHttpUrl(current);
  return suggested.filter((s) => s !== now);
}
