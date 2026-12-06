import { z } from 'zod';

/**
 * M56-⑪ 휴대폰 알림 (ntfy). The server already posts to Notification Center,
 * but overnight the owner is not at the Mac — this sends the same moments to
 * the phone through ntfy (free, no account: the topic name is the secret).
 *
 * Endpoints: GET/PUT /api/phone-notify, POST /api/phone-notify/test,
 * POST /api/phone/act/:token (the "계획 승인" / "다시 시도" phone buttons).
 */

/** The moments the owner can be told about, in the order the panel lists them. */
export const PHONE_NOTIFY_EVENTS = ['done', 'needs-review', 'failed', 'plan-approval', 'question', 'auth-problem'] as const;
export type PhoneNotifyEvent = (typeof PHONE_NOTIFY_EVENTS)[number];

export const PHONE_NOTIFY_EVENT_LABELS: Record<PhoneNotifyEvent, string> = {
  done: '일을 다 끝냈을 때',
  'needs-review': '팀장이 수정을 요구했거나 테스트가 통과하지 않을 때',
  failed: '일이 실패했을 때',
  'plan-approval': '계획 승인이 필요할 때',
  question: '팀이 질문했을 때',
  'auth-problem': '로그인이 풀렸을 때',
};

export const DEFAULT_NTFY_SERVER = 'https://ntfy.sh';

/** ntfy topic names: anyone who knows one can read it, so it doubles as the password. */
export const PHONE_TOPIC_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export function isValidPhoneTopic(topic: string): boolean {
  return PHONE_TOPIC_PATTERN.test(topic);
}

/**
 * scheme://host[:port][/path] with no credentials, query or fragment — the
 * shape of an ntfy server or of this dashboard as the phone sees it. A pattern
 * rather than `new URL` so this package needs no DOM/Node types.
 */
const HTTP_URL_PATTERN = /^https?:\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?(\/[A-Za-z0-9._~%!$&'()*+,;=:@/-]*)?$/;

/** The URL without trailing slashes, or '' when it is not an acceptable http(s) URL. */
export function normalizeHttpUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '');
  return HTTP_URL_PATTERN.test(trimmed) ? trimmed : '';
}

const httpUrl = (message: string, allowEmpty = false) =>
  z
    .string()
    .trim()
    .max(300, message)
    .refine((v) => (allowEmpty && v === '') || normalizeHttpUrl(v) !== '', message)
    .transform(normalizeHttpUrl);

export const phoneNotifySettingsSchema = z
  .object({
    enabled: z.boolean(),
    serverUrl: httpUrl('알림 서버 주소는 http:// 또는 https://로 시작해야 해요'),
    /** '' while not set up yet. */
    topic: z
      .string()
      .trim()
      .refine((v) => v === '' || isValidPhoneTopic(v), '주제는 영문·숫자·-·_로 8~64자여야 해요'),
    /** Where the phone reaches this server, e.g. http://192.168.0.10:8787. '' = no links or buttons. */
    dashboardUrl: httpUrl('대시보드 주소는 http:// 또는 https://로 시작해야 해요', true),
    events: z.array(z.enum(PHONE_NOTIFY_EVENTS)).transform((list) => PHONE_NOTIFY_EVENTS.filter((e) => list.includes(e))),
  })
  .refine((s) => !s.enabled || s.topic !== '', { message: '알림을 켜려면 주제를 정해 주세요', path: ['topic'] });

export type PhoneNotifySettings = z.infer<typeof phoneNotifySettingsSchema>;

export const DEFAULT_PHONE_NOTIFY_SETTINGS: PhoneNotifySettings = {
  enabled: false,
  serverUrl: DEFAULT_NTFY_SERVER,
  topic: '',
  dashboardUrl: '',
  events: [...PHONE_NOTIFY_EVENTS],
};

/** GET/PUT /api/phone-notify */
export interface PhoneNotifyInfo {
  settings: PhoneNotifySettings;
  /** AITEAM_PHONE_NOTIFY=0 on this server: nothing is ever sent. */
  sendingDisabled: boolean;
  /** AITEAM_ALLOW_LAN=1: the dashboard itself opens from the phone ("열기" link). */
  lanOpen: boolean;
  /** This Mac's addresses the phone might reach, e.g. ["http://192.168.0.10:8787"]. */
  suggestedDashboardUrls: string[];
}

/** POST /api/phone-notify/test */
export interface PhoneNotifyTestResult {
  ok: boolean;
  message: string;
}

const TOPIC_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

/**
 * A hard-to-guess topic: "aiteam-" + 16 characters from a 32-letter alphabet
 * (80 bits). `randomBytes` is crypto.getRandomValues in the browser and
 * node:crypto randomBytes on the server; 256 is a multiple of 32, so no bias.
 */
export function generatePhoneTopic(randomBytes: (n: number) => Uint8Array): string {
  let out = '';
  for (const b of randomBytes(16)) out += TOPIC_ALPHABET[b % TOPIC_ALPHABET.length];
  return `aiteam-${out}`;
}
