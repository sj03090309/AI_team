/**
 * Browser notifications for the one thing this dashboard exists to remove the
 * need to babysit: knowing when an overnight run finished, failed, or needs a
 * human. Before this, the only way to find out was to keep the tab open and
 * keep looking — the opposite of "unattended."
 */

export function notificationsSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

/**
 * Asks once. Safe to call on every mount — a no-op once the browser has
 * already recorded an answer (granted or denied), and browsers that block a
 * permission-request outside a user gesture just silently ignore this rather
 * than throwing.
 */
export function ensureNotificationPermission(): void {
  if (!notificationsSupported()) return;
  if (Notification.permission === 'default') {
    void Notification.requestPermission().catch(() => {});
  }
}

/**
 * Fires a system notification — but only when the tab genuinely isn't being
 * looked at. The dashboard already shows this same information on screen;
 * notifying a visible tab would just be a duplicate popup on top of what's
 * already there.
 */
export function notify(title: string, body: string): void {
  if (!notificationsSupported()) return;
  if (Notification.permission !== 'granted') return;
  if (document.visibilityState === 'visible') return;
  try {
    new Notification(title, { body });
  } catch {
    // Some environments (older Safari outside a service worker, certain
    // embedded webviews) throw on `new Notification` even when `granted` —
    // never let a notification failure take the app down with it.
  }
}
