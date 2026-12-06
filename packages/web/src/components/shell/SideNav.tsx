import { useMemo } from 'react';
import { useRunStore } from '../../store/runStore';
import { openPage, useShell } from '../../store/shellStore';
import { groupCounts } from '../taskQueue/queueGroups';
import { useQueueRows } from '../taskQueue/useQueueRows';
import { useAssistantUnread } from './side/assistantUnread';
import { FolderNav } from './nav/FolderNav';
import { PageLinks } from './nav/PageLinks';
import { StatusFilters } from './nav/StatusFilters';
import { UsageCard } from './nav/UsageCard';
import { effectiveFolder, filterCounts, rowsInFolder } from './nav/navModel';

/**
 * Left column (M58): the menu. The one big button to hand over a new task,
 * then what to look at (task status, folder, other pages folded under 더 보기),
 * and at the bottom how much usage is left. ⌘K still opens the command
 * palette; it just has no button. Below 1024px it lies down into a few rows.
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
        <button
          type="button"
          className="btn-primary w-full"
          aria-keyshortcuts="N"
          title="새 작업 맡기기 (N)"
          onClick={() => openPage('new')}
        >
          <span aria-hidden="true">＋</span> 새 작업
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
      </div>
    </div>
  );
}
