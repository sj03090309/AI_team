import { useEffect, useState } from 'react';
import { useRunStore, type AskEntry } from '../../../store/runStore';
import { useShell } from '../../../store/shellStore';
import { useDrawerMode } from './useDrawerMode';

/**
 * How many things the assistant has actually said. A "생각하는 중…" placeholder
 * is not one yet, and it turns into one *in place* (the log gets no longer when
 * the answer lands) — so counting the log's length would miss exactly the
 * reply the owner walked away from.
 */
export function countReplies(askLog: readonly Pick<AskEntry, 'role' | 'pending'>[]): number {
  return askLog.filter((e) => e.role === 'assistant' && !e.pending).length;
}

/**
 * Whether the assistant said something new while the owner could not see it.
 *
 * The rule: the column counts as seen while it is its own column (≥1360px —
 * always on screen) or while the drawer is open. Whatever the assistant had
 * said when the owner last looked is the baseline; more than that, with the
 * drawer shut, is unread. Opening the drawer clears it. Replies already in the
 * log when the page loads (restored from this tab's session) are the baseline
 * too, so a reload never starts with a dot.
 *
 * The assistant also speaks first — a failure at night, a broken folder the
 * health check found — so without this the drawer would turn those into talking to itself.
 * Only meaningful in drawer mode; on a wide screen it is always false.
 */
export function useAssistantUnread(): boolean {
  const replies = useRunStore((s) => countReplies(s.askLog));
  const sideOpen = useShell((s) => s.sideOpen);
  const drawer = useDrawerMode();
  const visible = !drawer || sideOpen;

  const [seen, setSeen] = useState(replies);
  useEffect(() => {
    if (visible) setSeen(replies);
  }, [visible, replies]);

  return !visible && replies > seen;
}
