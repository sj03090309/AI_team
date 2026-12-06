import { useEffect, useState } from 'react';

/**
 * The width at and below which the team & assistant column turns into a drawer.
 * Must match the `@media (max-width: 1359px)` block for `.shell-side` in
 * index.css — the CSS decides how it looks, this decides what the code does.
 */
const DRAWER_QUERY = '(max-width: 1359px)';

function matches(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(DRAWER_QUERY).matches;
}

/** True while the column is a drawer (hidden until opened) rather than its own column. */
export function useDrawerMode(): boolean {
  const [drawer, setDrawer] = useState(matches);
  useEffect(() => {
    const query = window.matchMedia(DRAWER_QUERY);
    const onChange = () => setDrawer(query.matches);
    onChange();
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return drawer;
}
