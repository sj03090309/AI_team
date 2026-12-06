import { notifyDesktop } from './desktop.js';

/**
 * Tells the owner about a moment that needs them (or that they will want to
 * know about in the morning): Notification Center on the Mac. Fire-and-forget.
 */
export function notifyOwner(
  title: string,
  message: string,
  opts: { sound?: boolean; taskId?: string | null } = {},
): void {
  notifyDesktop(title, message, opts.sound ?? false);
}
