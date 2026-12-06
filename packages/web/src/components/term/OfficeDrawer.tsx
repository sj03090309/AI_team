import { lazy, Suspense, useState } from 'react';

const CharacterOffice = lazy(() => import('../CharacterOffice').then((m) => ({ default: m.CharacterOffice })));

const KEY = 'aiteam.office.open';

function remembered(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * The pixel office, folded away by default in the terminal layout (M54).
 * The status line and queue already say who is working; the office is the
 * fun view, so it is one click away rather than the middle of the page — and
 * while folded it is not mounted, so its animation loop costs nothing.
 */
export function OfficeDrawer() {
  const [open, setOpen] = useState(remembered);
  function toggle() {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(KEY, next ? '1' : '0');
    } catch {
      // Not remembering is fine — it only decides the next visit's default.
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        className="term-btn self-start"
        aria-expanded={open}
        onClick={toggle}
      >
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> 우리 팀 사무실 {open ? '접기' : '보기'}
      </button>
      {open && (
        <Suspense fallback={<div className="panel skeleton h-[320px]" aria-hidden="true" />}>
          <CharacterOffice />
        </Suspense>
      )}
    </div>
  );
}
