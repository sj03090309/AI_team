import { lazy, Suspense } from 'react';

const CharacterOffice = lazy(() => import('../CharacterOffice').then((m) => ({ default: m.CharacterOffice })));

/**
 * The pixel office, shown only on its own page (M55, M58). It is the "for
 * show" piece, so it gets the full width of the column; while it is not open
 * it is not mounted at all, and its animation loop costs nothing. `embedded`:
 * the page above already carries the title.
 */
export function OfficeDrawer({ embedded = false }: { embedded?: boolean }) {
  return (
    <Suspense fallback={<div className="panel skeleton h-[320px]" aria-hidden="true" />}>
      <CharacterOffice embedded={embedded} />
    </Suspense>
  );
}
