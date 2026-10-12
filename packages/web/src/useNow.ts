import { useEffect, useState } from 'react';
import { usePageVisible } from './usePageVisible';

/**
 * The current time, re-read every `ms` while the tab is visible — for
 * countdowns and "N분째" labels. No point ticking for a tab nobody can see; it
 * re-syncs on return.
 */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  const visible = usePageVisible();
  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms, visible]);
  return now;
}
