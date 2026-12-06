import { lazy, Suspense } from 'react';

const CharacterOffice = lazy(() => import('../CharacterOffice').then((m) => ({ default: m.CharacterOffice })));

/**
 * The pixel office, shown only when 더 보기 → 사무실 opens it (M55). It is the
 * "for show" piece, so it gets the full width of the column; while it is not
 * open it is not mounted at all, and its animation loop costs nothing.
 */
export function OfficeDrawer() {
  return (
    <Suspense fallback={<div className="panel skeleton h-[320px]" aria-hidden="true" />}>
      <CharacterOffice />
    </Suspense>
  );
}
