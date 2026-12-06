import { useMemo } from 'react';
import { useRunStore } from '../../store/runStore';
import { openPage, useShell } from '../../store/shellStore';
import { groupCounts } from '../taskQueue/queueGroups';
import { useQueueRows } from '../taskQueue/useQueueRows';
import { useTermUi } from '../term/termUiStore';
import { useAssistantUnread } from './side/assistantUnread';
import { FolderNav } from './nav/FolderNav';
import { PageLinks } from './nav/PageLinks';
import { StatusFilters } from './nav/StatusFilters';
import { UsageCard } from './nav/UsageCard';
import { effectiveFolder, filterCounts, rowsInFolder } from './nav/navModel';

const COMMAND_KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K';

/**
 * Left column (M58): the menu. The logo and the one big button to hand over a
 * new task, then what to look at (task status, folder, other pages), and at the
 * bottom how much usage is left. Below 1024px it lies down into a few rows.
 */
export function SideNav() {
  const tasks = useRunStore((s) => s.tasks);
  const quota = useRunStore((s) => s.quota);
  const hydrated = useRunStore((s) => s.hydrated);
  const folderFilter = useRunStore((s) => s.folderFilter);
  const statusFilter = useShell((s) => s.statusFilter);
  const setStatusFilter = useShell((s) => s.setStatusFilter);
  const sideOpen = useShell((s) => s.sideOpen);
  const setSideOpen = useShell((s) => s.setSideOpen);
  const assistantUnread = useAssistantUnread();
  const setPaletteOpen = useTermUi((s) => s.setPaletteOpen);
  const rows = useQueueRows();

  // The same cut the list makes (folder first), so a number here is the number of cards there.
  const folder = effectiveFolder(tasks, folderFilter);
  const counts = useMemo(() => filterCounts(groupCounts(rowsInFolder(rows, folder))), [rows, folder]);
  // No quota after the first load means that load failed: show dashes, not zeros.
  const known = hydrated && quota !== null;

  // The middle (filters, folders, pages) scrolls on its own so the usage card at the
  // foot stays in view on a short window; stacked under 1024px nothing scrolls inside.
  return (
    <div className="flex h-full flex-col gap-4 px-3 py-4 max-lg:h-auto max-lg:flex-row max-lg:flex-wrap max-lg:items-start max-lg:gap-x-6 max-lg:gap-y-4">
      <div className="flex shrink-0 flex-col gap-4 max-lg:min-w-[200px] max-lg:flex-1">
        <h1 className="flex items-center gap-2.5 px-1 text-[16px] font-bold" style={{ color: 'var(--text-1)' }}>
          <span
            aria-hidden="true"
            className="grid h-[26px] w-[26px] place-items-center text-[14px] font-bold"
            style={{ borderRadius: 'var(--r-md)', background: 'var(--accent-fill)', color: 'var(--on-accent)' }}
          >
            a
          </span>
          aiteam
        </h1>
        <button type="button" className="btn-primary w-full" aria-keyshortcuts="N" onClick={() => openPage('new')}>
          새 작업 맡기기
          <kbd
            className="kbd"
            aria-hidden="true"
            style={{ background: 'rgba(255,255,255,0.16)', borderColor: 'rgba(255,255,255,0.28)', color: 'var(--on-accent)' }}
          >
            N
          </kbd>
        </button>
      </div>

      <nav
        aria-label="메뉴"
        className="-mx-3 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-3 py-1 max-lg:mx-0 max-lg:min-w-[200px] max-lg:overflow-visible max-lg:p-0"
      >
        <StatusFilters value={statusFilter} counts={counts} known={known} onChange={setStatusFilter} />
        <FolderNav />
        <PageLinks />
      </nav>

      <div className="flex shrink-0 flex-col gap-2 max-lg:min-w-[220px] max-lg:flex-1">
        <UsageCard />
        {/* Only drawn while the team & assistant column is a drawer (index.css, .shell-side-toggle). */}
        <button
          type="button"
          className="term-btn shell-side-toggle w-full"
          aria-expanded={sideOpen}
          aria-controls="side-panel"
          onClick={() => setSideOpen(!sideOpen)}
        >
          팀·비서
          {assistantUnread && (
            <span
              aria-label="새 소식"
              role="img"
              className="inline-block h-1.5 w-1.5 rounded-full"
              style={{ background: 'var(--jarvis)' }}
            />
          )}
        </button>
        {/* .term-btn centres its content and sits after the utilities in the cascade, so the spread is inline. */}
        <button
          type="button"
          className="term-btn term-btn-quiet w-full"
          style={{ justifyContent: 'space-between' }}
          onClick={() => setPaletteOpen(true)}
        >
          명령 찾기
          <kbd className="kbd" aria-hidden="true">
            {COMMAND_KEY}
          </kbd>
        </button>
      </div>
    </div>
  );
}
