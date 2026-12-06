import type { PhoneNotifyEvent } from '@aiteam/shared';
import { notifyDesktop } from './desktop.js';
import { notifyPhone } from './phone.js';

/**
 * Tells the owner about a moment that needs them (or that they will want to
 * know about in the morning): Notification Center on the Mac, and the phone
 * through ntfy when that is set up (M56-⑪). Both are fire-and-forget.
 */
export function notifyOwner(
  event: PhoneNotifyEvent,
  title: string,
  message: string,
  opts: { sound?: boolean; taskId?: string | null } = {},
): void {
  notifyDesktop(title, message, opts.sound ?? false);
  void notifyPhone({ event, title, message, taskId: opts.taskId });
}
