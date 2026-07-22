import { useEffect, useState } from 'react';

/**
 * Whether the tab is currently being looked at.
 *
 * This dashboard is meant to be left open all night while the team works, so
 * every timer that only drives visuals should stop while nobody is watching —
 * an idle background tab repainting a pixel office is pure battery burn.
 */
export function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const onChange = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  return visible;
}
