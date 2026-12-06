import { useEffect, useRef, type CSSProperties } from 'react';
import { openPage, openTask, useShell } from '../../store/shellStore';
import { AssistantPanel } from '../AssistantPanel';
import { StaffGrip, useColumns } from './ColumnGrips';
import { StaffSection } from './side/StaffSection';
import { useDrawerMode } from './side/useDrawerMode';

/**
 * The right column (M58): who on the team is doing what, and the assistant.
 *
 * Wide screens give it a column of its own. Narrower ones turn it into a
 * drawer that the nav's 팀·비서 button opens — the drawer then has to behave
 * like one: focus moves in and goes back, Esc and the ✕ close it, and choosing
 * something in it closes it so the answer is not hidden behind the drawer.
 */
export function SidePanel() {
  const sideOpen = useShell((s) => s.sideOpen);
  const setSideOpen = useShell((s) => s.setSideOpen);
  const drawer = useDrawerMode();
  const asideRef = useRef<HTMLElement>(null);
  const open = drawer && sideOpen;
  const staffPct = useColumns((s) => s.saved.staff);

  // Only while it is an open drawer: Esc closes it (and is left alone
  // otherwise — a closed drawer must not eat the Esc that dialogs and text
  // boxes elsewhere on the page are waiting for).
  useEffect(() => {
    if (!open) return;
    const aside = asideRef.current;
    const opener = document.activeElement;
    // Land inside the drawer, unless something in it already took the focus
    // (a suggestion that opened the drawer to fill the box).
    const inside = aside?.contains(opener) ?? false;
    if (!inside) aside?.focus();

    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
      setSideOpen(false);
    }
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      // Back to the button that opened it, so the keyboard is not left in a hidden panel.
      if (!inside && opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [open, setSideOpen]);

  function leave(show: () => void) {
    show();
    if (drawer) setSideOpen(false);
  }

  return (
    <aside
      ref={asideRef}
      tabIndex={-1}
      aria-label="팀과 비서"
      className={`flex h-full min-h-0 flex-col outline-none${staffPct !== undefined ? ' side-staff-sized' : ''}`}
      style={staffPct !== undefined ? ({ '--staff-h': `${staffPct}%` } as CSSProperties) : undefined}
    >
      {/* The drawer's own header; the column has none, its sections have headings. */}
      <div
        className="hidden items-center justify-between gap-2 py-1 pl-4 pr-2 max-[1359px]:flex"
        style={{ borderBottom: '1px solid var(--line)' }}
      >
        <span className="text-[14px] font-semibold" style={{ color: 'var(--text-1)' }}>
          팀·비서
        </span>
        <button
          type="button"
          className="shell-side-close h-10 w-10 items-center justify-center rounded-[--r-md] text-[18px] transition-colors duration-[180ms] hover:bg-[--surface-3]"
          style={{ color: 'var(--text-2)' }}
          aria-label="팀·비서 닫기"
          onClick={() => setSideOpen(false)}
        >
          <span aria-hidden="true">✕</span>
        </button>
      </div>

      <StaffSection
        onOpenTask={(taskId) => leave(() => openTask(taskId))}
        onOpenOffice={() => leave(() => openPage('office'))}
      />
      <StaffGrip containerRef={asideRef} />
      <AssistantPanel />
    </aside>
  );
}
