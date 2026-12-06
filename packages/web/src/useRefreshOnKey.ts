import { useEffect, useRef } from 'react';
import { usePageVisible } from './usePageVisible';

/**
 * Calls `load` once for every new `key`, but only while the tab is being
 * looked at (M60). A key that changes while the tab is hidden is caught up
 * with a single call when it is shown again — five changes overnight cost one
 * request in the morning, not five in the dark. `key` should name exactly
 * what the data depends on (a count of finished tasks, say), so that an
 * unrelated change does not refetch anything.
 *
 * `settleMs` waits for a burst of changes to finish before loading. The first
 * call for a mounted component goes out the same way, so a freshly opened
 * page still loads on its own.
 */
export function useRefreshOnKey(key: string, load: () => void, settleMs = 0): void {
  const visible = usePageVisible();
  const loadedKey = useRef<string | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (!visible || loadedKey.current === key) return;
    const run = () => {
      loadedKey.current = key;
      loadRef.current();
    };
    if (settleMs <= 0) {
      run();
      return;
    }
    const timer = setTimeout(run, settleMs);
    return () => clearTimeout(timer);
  }, [key, visible, settleMs]);
}
