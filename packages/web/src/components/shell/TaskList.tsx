import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { retryTask } from '../../api/client';
import { useJourneyStore } from '../../store/journeyStore';
import { useRunStore } from '../../store/runStore';
import { openPage, openTask, useShell } from '../../store/shellStore';
import { useNow } from '../../useNow';
import { folderLabels, groupRows, retryableIds, type QueueRow } from '../taskQueue/queueGroups';
import { useQueueRows } from '../taskQueue/useQueueRows';
import { useStageProgress } from '../taskQueue/useStageProgress';
import { useTermUi } from '../term/termUiStore';
import { effectiveFolder } from './nav/navModel';
import { GroupSection } from './list/GroupSection';
import { ListSkeleton, LoadFailed, NoMatches, NoTasks } from './list/ListStates';
import { DoneLine, MineCard, RunCard, WaitLine } from './list/TaskCards';
import { buildListGroups, pickInitial, visibleTaskIds, type ListGroup } from './list/listModel';
import { folderNameOf, retryAllFailure } from './list/rowText';
import { useListKeys } from './list/useListKeys';
import { useScheduledTaskIds } from './list/useScheduledTaskIds';

/**
 * Second column (M58): the tasks as an inbox — what needs the owner first as
 * cards, then what is running, what waits and what is done. The menu on the
 * left picks the status and folder; the box on top narrows by words. A click
 * (or j/k) opens the task in the main column; everything you can *do* to a
 * task lives there, so the rows here are only buttons that open.
 */
export function TaskList() {
  const tasks = useRunStore((s) => s.tasks);
  const hydrated = useRunStore((s) => s.hydrated);
  const hydrate = useRunStore((s) => s.hydrate);
  const loadTasks = useRunStore((s) => s.loadTasks);
  const quota = useRunStore((s) => s.quota);
  const runBriefs = useRunStore((s) => s.runBriefs);
  const folderFilter = useRunStore((s) => s.folderFilter);
  const setFolderFilter = useRunStore((s) => s.setFolderFilter);
  const statusFilter = useShell((s) => s.statusFilter);
  const setStatusFilter = useShell((s) => s.setStatusFilter);
  const openTaskId = useJourneyStore((s) => s.openTaskId);
  const doneOpen = useTermUi((s) => s.doneOpen);
  const setDoneOpen = useTermUi((s) => s.setDoneOpen);

  // "12분 전" moves by the minute; ticking faster would only re-draw every card for nothing.
  const now = useNow(30_000);
  const [search, setSearch] = useState('');
  const [retryingAll, setRetryingAll] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const rootRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const progress = useStageProgress(tasks, runBriefs);
  const rows = useQueueRows(progress);
  const scheduledIds = useScheduledTaskIds();

  const folder = effectiveFolder(tasks, folderFilter);
  const labels = useMemo(() => folderLabels([...new Set(tasks.map((t) => t.workspacePath))]), [tasks]);
  const groups = useMemo(
    () => buildListGroups(rows, { statusFilter, folder, search, doneOpen }),
    [rows, statusFilter, folder, search, doneOpen],
  );
  const visibleIds = useMemo(() => visibleTaskIds(groups), [groups]);
  useListKeys(visibleIds, rootRef, searchRef);

  /** Nothing came back at all: the first fetch failed, not "you have no tasks". */
  const loadFailed = hydrated && tasks.length === 0 && quota === null;

  // Once, after the first successful load: show something rather than an empty
  // main column — what waits on the owner, else what is running, else the form.
  const started = useRef(false);
  const autoOpened = useRef<string | null>(null);
  useEffect(() => {
    if (started.current || !hydrated || loadFailed) return;
    started.current = true;
    if (useJourneyStore.getState().openTaskId || useShell.getState().page) return;
    const pick = pickInitial(groupRows(rows, null, true));
    if (pick.kind === 'task') {
      autoOpened.current = pick.id;
      openTask(pick.id);
    } else openPage(pick.page);
  }, [hydrated, loadFailed, rows]);

  // Keep the open task on screen, whether it was opened here, by key or from the ⌘K palette.
  // Not for the one opened by itself at load: it is at the top of its group, and where the
  // columns stack (under 1024px) scrolling to it would jump the page past the menu.
  useEffect(() => {
    if (!openTaskId) return;
    if (autoOpened.current === openTaskId) {
      autoOpened.current = null;
      return;
    }
    document.getElementById(`task-card-${openTaskId}`)?.scrollIntoView({ block: 'nearest' });
  }, [openTaskId]);

  /**
   * One press for everything in 내 차례 that can be retried. Deliberately
   * leaves out 올리면 끝: retrying is local and reversible — the worst case is
   * usage spent on this machine — while landing a change goes onto a branch
   * shared with others, and "all of them" is not the frame in which to land
   * changes nobody has looked at.
   */
  async function handleRetryAll(ids: string[]) {
    setRetryError(null);
    setRetryingAll(true);
    let failed = 0;
    for (const id of ids) {
      try {
        await retryTask(id);
      } catch {
        failed += 1;
      }
    }
    setRetryingAll(false);
    await loadTasks();
    if (failed > 0) setRetryError(retryAllFailure(ids.length, failed));
  }

  function resetFilters() {
    setStatusFilter('all');
    setFolderFilter(null);
    setSearch('');
  }

  function onSearchKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== 'Escape' || e.nativeEvent.isComposing) return;
    setSearch('');
    e.currentTarget.blur();
  }

  function renderRow(row: QueueRow) {
    const { task } = row;
    const common = {
      row,
      selected: openTaskId === task.id,
      folderLabel: labels.get(task.workspacePath) ?? folderNameOf(task.workspacePath),
      now,
      onOpen: openTask,
    };
    switch (row.group) {
      case 'mine':
        return <MineCard {...common} />;
      case 'run':
        return (
          <RunCard
            {...common}
            stage={task.runId ? (runBriefs[task.runId]?.currentStage ?? null) : null}
            progress={task.runId ? (progress[task.runId] ?? null) : null}
          />
        );
      case 'wait':
        return <WaitLine {...common} scheduled={scheduledIds.has(task.id)} />;
      case 'done':
        return <DoneLine {...common} />;
    }
  }

  function renderGroup(g: ListGroup) {
    const retryable = g.key === 'mine' ? retryableIds(g) : [];
    return (
      <GroupSection
        key={g.key}
        group={g}
        doneOpen={doneOpen}
        onToggleDone={() => setDoneOpen(!doneOpen)}
        action={
          retryable.length > 1 ? (
            <button
              type="button"
              className="term-btn"
              onClick={() => void handleRetryAll(retryable)}
              disabled={retryingAll}
              title="멈춘 곳부터 이어서 다시 해요. 사용량을 써요."
            >
              {retryingAll ? '맡기는 중…' : `${retryable.length}개 전부 다시 시도`}
            </button>
          ) : undefined
        }
        notice={
          g.key === 'mine' && retryError ? (
            <p role="alert" className="break-words text-[13px] leading-relaxed" style={{ color: 'var(--danger)' }}>
              <span aria-hidden="true">✕ </span>
              {retryError}
            </p>
          ) : undefined
        }
        renderRow={renderRow}
      />
    );
  }

  const searchable = hydrated && !loadFailed && tasks.length > 0;

  return (
    <section ref={rootRef} aria-label="작업 목록" aria-busy={!hydrated} className="flex min-h-full flex-col gap-6 px-4 py-4">
      {searchable && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="task-search" className="h-label">
              작업 찾기
            </label>
            <kbd className="kbd" aria-hidden="true">
              /
            </kbd>
          </div>
          <input
            id="task-search"
            ref={searchRef}
            type="search"
            className="field field-sm"
            placeholder="제목이나 폴더 이름"
            autoComplete="off"
            spellCheck={false}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={onSearchKey}
          />
        </div>
      )}

      {loadFailed ? (
        <LoadFailed onRetry={() => void hydrate().catch(() => {})} />
      ) : !hydrated ? (
        <ListSkeleton />
      ) : tasks.length === 0 ? (
        <NoTasks onNew={() => openPage('new')} />
      ) : groups.length === 0 ? (
        <NoMatches onReset={resetFilters} />
      ) : (
        <div className="flex flex-col gap-6">{groups.map(renderGroup)}</div>
      )}
    </section>
  );
}
