import { useEffect, useId, useRef, useState } from 'react';

export interface MenuItem {
  id: string;
  label: string;
  /** One plain sentence under the label. */
  hint?: string;
  /** Destructive: drawn in the warning colour, and said in words by the hint. */
  danger?: boolean;
  onSelect: () => void;
}

/**
 * A button that opens a short menu of actions (the "더 보기" of the task
 * header). Keyboard: Enter / Space / ↓ opens on the first item, ↑ on the last;
 * arrows, Home and End move; Esc closes and returns to the button; Tab leaves.
 * A click anywhere else closes it.
 */
export function ActionMenu({ label, items }: { label: string; items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  /** Which item the menu opens on — set by the key that opened it. */
  const [start, setStart] = useState<'first' | 'last'>('first');
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const els = itemRefs.current.filter((el): el is HTMLButtonElement => el !== null);
    (start === 'last' ? els[els.length - 1] : els[0])?.focus();
  }, [open, start]);

  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      if (e.target instanceof Node && !rootRef.current?.contains(e.target)) setOpen(false);
    }
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) buttonRef.current?.focus();
  }

  function onButtonKey(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setStart(e.key === 'ArrowUp' ? 'last' : 'first');
      setOpen(true);
    }
  }

  function onMenuKey(e: React.KeyboardEvent) {
    const els = itemRefs.current.filter((el): el is HTMLButtonElement => el !== null);
    const i = els.indexOf(document.activeElement as HTMLButtonElement);
    const go = (n: number) => {
      e.preventDefault();
      els[(n + els.length) % els.length]?.focus();
    };
    switch (e.key) {
      case 'ArrowDown':
        return go(i + 1);
      case 'ArrowUp':
        return go(i - 1);
      case 'Home':
        return go(0);
      case 'End':
        return go(els.length - 1);
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        return close(true);
      case 'Tab':
        return close(false);
    }
  }

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        className="btn-ghost min-h-[40px]"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => {
          setStart('first');
          setOpen((v) => !v);
        }}
        onKeyDown={onButtonKey}
      >
        {label}
        <span aria-hidden="true" style={{ opacity: 0.7 }}>
          {open ? '▴' : '▾'}
        </span>
      </button>

      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label={label}
          className="anim-rise absolute right-0 top-[calc(100%+4px)] z-20 w-[300px] max-w-[calc(100vw-32px)] p-1"
          style={{
            borderRadius: 'var(--r-md)',
            border: '1px solid var(--line-strong)',
            background: 'var(--surface-3)',
            boxShadow: 'var(--elev-2)',
          }}
          onKeyDown={onMenuKey}
        >
          {items.map((item, i) => (
            <button
              key={item.id}
              ref={(el) => {
                itemRefs.current[i] = el;
              }}
              type="button"
              role="menuitem"
              className="flex min-h-[40px] w-full flex-col items-start gap-0.5 px-3 py-2 text-left hover:bg-white/[0.06] focus-visible:bg-white/[0.06] focus-visible:outline-offset-[-2px]"
              style={{ borderRadius: 'var(--r-sm)', transition: 'background-color var(--dur) var(--ease)' }}
              onClick={() => {
                close(true);
                item.onSelect();
              }}
            >
              <span className="text-[14px] font-medium" style={{ color: item.danger ? 'var(--danger)' : 'var(--text-1)' }}>
                {item.label}
              </span>
              {item.hint && (
                <span className="text-[13px] leading-snug" style={{ color: 'var(--text-3)' }}>
                  {item.hint}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
