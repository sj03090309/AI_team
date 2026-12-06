import { useEffect, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { create } from 'zustand';
import {
  clampStaff,
  COLUMN_LIMITS,
  COLUMNS_STORAGE_KEY,
  fitWidths,
  layoutOf,
  parseSaved,
  resizeColumn,
  type ColumnKey,
  type ColumnWidths,
} from './columns';

/*
 * The column edges the owner can drag: menu | task list | main | team & assistant,
 * and inside the right column the line between the team and the assistant.
 * What was dragged is remembered in this browser; a double-click on an edge puts
 * that one back.
 */

interface Saved extends Partial<ColumnWidths> {
  /** The team part of the right column, % of its height. Unset = as before (up to 55%). */
  staff?: number;
}

function readSaved(): Saved {
  try {
    return parseSaved(localStorage.getItem(COLUMNS_STORAGE_KEY));
  } catch {
    return {};
  }
}

function writeSaved(saved: Saved) {
  try {
    if (Object.keys(saved).length === 0) localStorage.removeItem(COLUMNS_STORAGE_KEY);
    else localStorage.setItem(COLUMNS_STORAGE_KEY, JSON.stringify(saved));
  } catch {
    /* private mode or full: the widths just won't survive a reload */
  }
}

export const useColumns = create<{
  saved: Saved;
  set: (patch: Saved) => void;
  reset: (key: ColumnKey | 'staff') => void;
}>((set, get) => ({
  saved: readSaved(),
  set: (patch) => {
    const saved = { ...get().saved, ...patch };
    writeSaved(saved);
    set({ saved });
  },
  reset: (key) => {
    const saved = { ...get().saved };
    delete saved[key];
    writeSaved(saved);
    set({ saved });
  },
}));

function useViewport(): number {
  const [vw, setVw] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setVw(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return vw;
}

/** The widths to draw, as CSS variables for the shell grid (index.css, .shell). */
export function useColumnStyle(): { style: CSSProperties; widths: ColumnWidths; viewport: number } {
  const saved = useColumns((s) => s.saved);
  const viewport = useViewport();
  const widths = fitWidths(saved, viewport);
  const style = {
    '--col-nav': `${widths.nav}px`,
    '--col-list': `${widths.list}px`,
    '--col-side': `${widths.side}px`,
  } as CSSProperties;
  return { style, widths, viewport };
}

const LABEL: Record<ColumnKey, string> = {
  nav: '메뉴 너비',
  list: '작업 목록 너비',
  side: '팀·비서 너비',
};

/** Arrow keys move an edge this far; with Shift, further. */
const STEP = 16;

function Grip({ col, widths, viewport }: { col: ColumnKey; widths: ColumnWidths; viewport: number }) {
  const save = useColumns((s) => s.set);
  const reset = useColumns((s) => s.reset);
  const [dragging, setDragging] = useState(false);
  // The right column grows when its edge moves left.
  const sign = col === 'side' ? -1 : 1;

  function moveTo(width: number) {
    const next = resizeColumn(widths, col, width, viewport);
    save({ [col]: next[col] });
  }

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = widths[col];
    setDragging(true);
    document.body.classList.add('col-resizing');
    const onMove = (ev: globalThis.PointerEvent) => moveTo(startW + sign * (ev.clientX - startX));
    const onUp = () => {
      setDragging(false);
      document.body.classList.remove('col-resizing');
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
    };
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const step = e.shiftKey ? STEP * 4 : STEP;
    if (e.key === 'ArrowLeft') moveTo(widths[col] - sign * step);
    else if (e.key === 'ArrowRight') moveTo(widths[col] + sign * step);
    else if (e.key === 'Home' || e.key === 'Enter') reset(col);
    else return;
    e.preventDefault();
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={LABEL[col]}
      aria-valuemin={COLUMN_LIMITS[col].min}
      aria-valuemax={COLUMN_LIMITS[col].max}
      aria-valuenow={widths[col]}
      tabIndex={0}
      title="끌어서 너비 조절 · 두 번 누르면 원래대로"
      className={`col-grip col-grip-${col}`}
      data-dragging={dragging || undefined}
      onPointerDown={onPointerDown}
      onDoubleClick={() => reset(col)}
      onKeyDown={onKeyDown}
    />
  );
}

/** The three column edges. Hidden by CSS where the layout stacks or the right column is a drawer. */
export function ColumnGrips({ widths, viewport }: { widths: ColumnWidths; viewport: number }) {
  if (layoutOf(viewport) === 'stacked') return null;
  return (
    <>
      <Grip col="nav" widths={widths} viewport={viewport} />
      <Grip col="list" widths={widths} viewport={viewport} />
      {layoutOf(viewport) === 'wide' && <Grip col="side" widths={widths} viewport={viewport} />}
    </>
  );
}

/**
 * The line between the team and the assistant in the right column. Drags the
 * team part's height; a double-click goes back to "as tall as it needs, up to 55%".
 */
export function StaffGrip({ containerRef }: { containerRef: { current: HTMLElement | null } }) {
  const staff = useColumns((s) => s.saved.staff);
  const save = useColumns((s) => s.set);
  const reset = useColumns((s) => s.reset);
  const [dragging, setDragging] = useState(false);

  function currentPct(): number {
    if (staff !== undefined) return staff;
    const box = containerRef.current;
    const section = box?.querySelector<HTMLElement>('.side-staff');
    if (!box || !section) return 40;
    return (section.offsetHeight / Math.max(1, box.clientHeight)) * 100;
  }

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    setDragging(true);
    document.body.classList.add('row-resizing');
    const onMove = (ev: globalThis.PointerEvent) => {
      const box = containerRef.current?.getBoundingClientRect();
      if (!box || box.height <= 0) return;
      save({ staff: clampStaff(((ev.clientY - box.top) / box.height) * 100) });
    };
    const onUp = () => {
      setDragging(false);
      document.body.classList.remove('row-resizing');
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
    };
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const step = e.shiftKey ? 10 : 3;
    if (e.key === 'ArrowUp') save({ staff: clampStaff(currentPct() - step) });
    else if (e.key === 'ArrowDown') save({ staff: clampStaff(currentPct() + step) });
    else if (e.key === 'Home' || e.key === 'Enter') reset('staff');
    else return;
    e.preventDefault();
  }

  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label="팀과 비서 사이 높이"
      tabIndex={0}
      title="끌어서 높이 조절 · 두 번 누르면 원래대로"
      className="row-grip"
      data-dragging={dragging || undefined}
      onPointerDown={onPointerDown}
      onDoubleClick={() => reset('staff')}
      onKeyDown={onKeyDown}
    />
  );
}
