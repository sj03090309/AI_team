import { execFile } from 'node:child_process';
import { platform } from 'node:os';

/**
 * Desktop notifications straight from the server process.
 *
 * The browser Notification API (web/src/notifications.ts) can only fire while
 * a tab is open, which is exactly when it is least needed: this tool exists to
 * work overnight, and nobody leaves a browser open overnight. A run that fails
 * at 3am was completely silent until morning. The server, unlike the tab, is
 * always up (launchd KeepAlive), so it can post to Notification Center itself.
 *
 * macOS only — that is the documented platform for this tool. Elsewhere this
 * degrades to nothing rather than erroring.
 */

const enabled = platform() === 'darwin' && process.env.AITEAM_DESKTOP_NOTIFICATIONS !== '0';

/**
 * Escapes a value for embedding in an AppleScript string literal.
 *
 * Task titles come from the owner and stage reports come from the agents, so
 * neither is trusted to be quote-free. There is no shell in the path here
 * (execFile, not exec), so the only injection surface is AppleScript's own
 * string syntax: a stray `"` would end the literal and let the rest of the
 * text run as script. Backslash must be escaped first or it would re-escape
 * the quotes added after it.
 */
function escapeAppleScript(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    // Newlines/CRs are not valid inside an AppleScript literal at all.
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 200);
}

/**
 * Posts a notification. Fire-and-forget by design: a notification failing is
 * never a reason to disturb a pipeline that is otherwise fine, and the caller
 * is usually mid-run.
 */
export function notifyDesktop(title: string, message: string, sound = false): void {
  if (!enabled) return;

  const script =
    `display notification "${escapeAppleScript(message)}" ` +
    `with title "나의 AI 개발팀" ` +
    `subtitle "${escapeAppleScript(title)}"` +
    (sound ? ' sound name "Submarine"' : '');

  execFile('osascript', ['-e', script], (err) => {
    if (err) console.warn(`[notify] 데스크톱 알림 실패: ${err.message}`);
  });
}
