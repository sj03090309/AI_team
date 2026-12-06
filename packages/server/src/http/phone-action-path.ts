/**
 * The one URL a phone may call without the dashboard (M56-⑪): the "계획 승인"
 * / "다시 시도" button in an ntfy push. The ntfy app on the phone sends it from
 * the Wi-Fi/Tailscale address, with the Mac's LAN name as Host — exactly what
 * the loopback and origin guards are there to refuse. Its authority is the
 * token instead: 32 random bytes, single use, 24 hours, one task, one action.
 * Both guards let this exact shape through and nothing else.
 */
export const PHONE_ACT_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function isPhoneActionRequest(method: string, url: string): boolean {
  if (method !== 'POST') return false;
  const path = url.split('?')[0];
  const prefix = '/api/phone/act/';
  return path.startsWith(prefix) && PHONE_ACT_TOKEN_PATTERN.test(path.slice(prefix.length));
}
