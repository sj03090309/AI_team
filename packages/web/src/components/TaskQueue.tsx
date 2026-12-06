import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { Task } from '@aiteam/shared';
import {
  acceptTask,
  cancelTask,
  createFollowUp,
  mergeRunPr,
  patchTask,
  retryTask,
  removeTask,
} from '../api/client';
import { useNow } from '../useNow';
import { useRunStore } from '../store/runStore';
import { TaskComposer } from './taskQueue/TaskComposer';
import { TaskFilterBar } from './taskQueue/TaskFilterBar';
import { TaskRow } from './taskQueue/TaskRow';
import type { TaskRowHandlers } from './taskQueue/TaskRowActions';
import {
  canFollowUp,
  filterTasks,
  latestTaskPerWorkspace,
  moveSelection,
  RETRYABLE,
  URGENT_PRIORITY,
  type TaskFilter,
} from './taskQueue/taskQueueModel';

/** On-screen names for the two coding agents. */
export { ENGINE_LABEL } from './taskQueue/taskQueueModel';

/**
 * Split out of the main bundle: this dialog (plus the delete-info fetching it
 * pulls in) is only ever reached by deliberately choosing to destroy a
 * project, which most sessions never do. Nothing renders until `deleteFor` is
 * set, so there is no fallback to design — the click that opens it is what
 * starts the fetch, and it is a couple of KB over a local connection.
 */
const DeleteWorkspaceDialog = lazy(() =>
  import('./DeleteWorkspaceDialog').then((m) => ({ default: m.DeleteWorkspaceDialog })),
);

/**
 * Minimal work-queue UI: an add-task form + a list of queued/running/done
 * tasks. The scheduler (server/src/scheduler/index.ts) drains this queue on
 * its own — this component only does CRUD, same as the underlying routes.
 * Reacts to: task-queued/task-updated/task-started/task-completed (all
 * trigger a GET /api/tasks refetch via the store, see store/runStore.ts).
 *
 * The form lives in taskQueue/TaskComposer, each row in taskQueue/TaskRow;
 * this component owns what they share — the one-at-a-time submission flag,
 * the error/notice line, and which row has an inline box open.
 */
export function TaskQueue() {
  const tasks = useRunStore((s) => s.tasks);
  const loadTasks = useRunStore((s) => s.loadTasks);
  const cancelRequested = useRunStore((s) => s.cancelRequested);
  const blockedTaskIds = useRunStore((s) => s.blockedTaskIds);

  const viewRun = useRunStore((s) => s.viewRun);
  const shownRunId = useRunStore((s) => s.currentRun?.id ?? null);
  const folderFilter = useRunStore((s) => s.folderFilter);
  const setFolderFilter = useRunStore((s) => s.setFolderFilter);
  const selectedTaskId = useRunStore((s) => s.selectedTaskId);
  const setSelectedTaskId = useRunStore((s) => s.setSelectedTaskId);
  const armedKey = useRunStore((s) => s.armedKey);
  const setArmedKey = useRunStore((s) => s.setArmedKey);

  const [submitting, setSubmitting] = useState(false);
  const submitInFlight = useRef(false);
  /** Task id whose prompt is being edited inline (pending tasks only). */
  const [editFor, setEditFor] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  /** Queue filter: status bucket + free-text search. */
  const [filter, setFilter] = useState<TaskFilter>('all');
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);

  // "기능 추가": which finished task the inline follow-up box is open for.
  const [followUpFor, setFollowUpFor] = useState<string | null>(null);
  const [followUpText, setFollowUpText] = useState('');

  /** Task whose workspace the destructive-delete dialog is open for. */
  const [deleteFor, setDeleteFor] = useState<string | null>(null);
  /** Task id whose retry request is still in flight (M13). */
  const [retrying, setRetrying] = useState<string | null>(null);
  /** Task id whose "이대로 괜찮아요" is in flight (M46). */
  const [accepting, setAccepting] = useState<string | null>(null);
  /** A one-off note after an action that succeeded with something to say (e.g. the PR it opened). */
  const [notice, setNotice] = useState<string | null>(null);
  // Said once, then out of the way — it sits above the form, not on the row.
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 8000);
    return () => clearTimeout(t);
  }, [notice]);

  // PR and stop reason for every task's run arrive with the task list itself
  // (M47) — this used to be one GET /api/runs/:id per finished task, plus one
  // per stopped task, re-asked whenever a stopped task changed.
  const runBriefs = useRunStore((s) => s.runBriefs);
  // Minute resolution is all "N분째" needs.
  const now = useNow(60_000);
  /** runId whose "이대로 반영하기" is in flight. */
  const [merging, setMerging] = useState<string | null>(null);

  async function handleCancel(taskId: string) {
    setError(null);
    try {
      await cancelTask(taskId);
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  /** The newest task in each workspace folder — see latestTaskPerWorkspace. */
  const latestPerWorkspace = useMemo(() => latestTaskPerWorkspace(tasks), [tasks]);

  // A folder picked in the tree that no longer has tasks would hide everything.
  const folder = folderFilter && tasks.some((t) => t.workspacePath === folderFilter) ? folderFilter : null;

  /** Status buckets the filter chips map onto, narrowed to the folder picked in the tree. */
  const visibleTasks = useMemo(
    () => filterTasks(tasks, filter, search, folder),
    [tasks, filter, search, folder],
  );

  async function handleSaveEdit(taskId: string) {
    if (!editText.trim()) return;
    setError(null);
    try {
      await patchTask(taskId, { prompt: editText.trim() });
      setEditFor(null);
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRetry(taskId: string) {
    setError(null);
    setRetrying(taskId);
    try {
      await retryTask(taskId);
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetrying(null);
    }
  }

  async function handleAccept(taskId: string) {
    setError(null);
    setNotice(null);
    setAccepting(taskId);
    try {
      const r = await acceptTask(taskId);
      if (r.publishError) setError(r.publishError);
      else if (r.prUrl) setNotice('받아들였어요. GitHub에 확인용 변경(PR)도 올려뒀어요 — "이대로 반영하기"로 합칠 수 있어요.');
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAccepting(null);
    }
  }

  /** Opens this task's team record in the chat column — and brings it into view on a narrow screen. */
  async function handleView(runId: string) {
    setError(null);
    try {
      await viewRun(runId);
      const chat = document.getElementById('team-chat');
      if (chat) {
        const r = chat.getBoundingClientRect();
        if (r.top > window.innerHeight || r.bottom < 0) chat.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleBump(taskId: string) {
    setError(null);
    try {
      await patchTask(taskId, { priority: URGENT_PRIORITY });
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleMerge(runId: string) {
    setMerging(runId);
    setError(null);
    try {
      await mergeRunPr(runId);
      // Re-read the real state instead of faking it locally (M34): the server
      // records the merge, and the refreshed list carries it back.
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMerging(null);
    }
  }

  async function handleFollowUp(taskId: string) {
    if (submitInFlight.current) return;
    if (!followUpText.trim()) return;
    if (!canFollowUp(useRunStore.getState().tasks, taskId)) {
      setError('이 폴더에 더 최근 작업이 있어요. 최신 작업을 완료한 뒤 그 결과에서 이어서 맡겨 주세요.');
      return;
    }
    submitInFlight.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await createFollowUp(taskId, followUpText.trim());
      setFollowUpFor(null);
      setFollowUpText('');
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      submitInFlight.current = false;
      setSubmitting(false);
    }
  }

  async function handleDelete(id: string) {
    setError(null);
    try {
      await removeTask(id);
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  // The keyboard (M54). j/k move a cursor over the visible rows, enter opens
  // that task's record, n and / jump to the form and search box. "a" and "r"
  // need a second press: accepting can open a PR and retrying spends the
  // usage window, so one stray keystroke must never do either.
  const keyState = useRef({ visibleTasks, selectedTaskId, armedKey, deleteFor });
  keyState.current = { visibleTasks, selectedTaskId, armedKey, deleteFor };
  const keyActions = useRef({ handleView, handleAccept, handleRetry });
  keyActions.current = { handleView, handleAccept, handleRetry };

  useEffect(() => {
    function focusById(id: string): boolean {
      const el = document.getElementById(id);
      if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return false;
      el.focus();
      el.scrollIntoView({ block: 'nearest' });
      return true;
    }
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) {
        if (e.key === 'Escape') target.blur();
        return;
      }
      const st = keyState.current;
      if (st.deleteFor) return; // a dialog is open — it owns the keyboard
      const ids = st.visibleTasks.map((t) => t.id);
      const selected = st.visibleTasks.find((t) => t.id === st.selectedTaskId) ?? null;
      const armed = st.armedKey;
      const { setArmedKey: arm, setSelectedTaskId: select } = useRunStore.getState();
      // Any key other than the armed one disarms it.
      if (armed && e.key !== armed.key) arm(null);

      const twoPress = (key: 'a' | 'r', label: string, run: (id: string) => void) => {
        if (!selected) return;
        if (armed && armed.key === key && armed.taskId === selected.id) {
          arm(null);
          run(selected.id);
        } else {
          arm({ key, taskId: selected.id, title: selected.title || selected.prompt, label });
        }
      };

      switch (e.key) {
        case 'j':
          select(moveSelection(ids, st.selectedTaskId, 1));
          break;
        case 'k':
          select(moveSelection(ids, st.selectedTaskId, -1));
          break;
        case 'Enter':
          if (!selected?.runId) return;
          void keyActions.current.handleView(selected.runId);
          break;
        case 'a':
          if (selected?.status !== 'needs-review') return;
          twoPress('a', '받아들여요', (id) => void keyActions.current.handleAccept(id));
          break;
        case 'r':
          if (!selected || !RETRYABLE.has(selected.status)) return;
          twoPress('r', '멈춘 곳부터 다시 시도해요', (id) => void keyActions.current.handleRetry(id));
          break;
        case 'n':
          if (!focusById('task-composer-input')) return;
          break;
        case '/':
          if (!focusById('task-search-input') && !focusById('task-composer-input')) return;
          break;
        case 'Escape':
          select(null);
          arm(null);
          break;
        default:
          return;
      }
      e.preventDefault();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // An armed key lapses on its own — a second press minutes later is not a confirmation.
  useEffect(() => {
    if (!armedKey) return;
    const t = setTimeout(() => setArmedKey(null), 4000);
    return () => clearTimeout(t);
  }, [armedKey, setArmedKey]);

  // Keep the cursor row on screen as j/k walk past the fold.
  useEffect(() => {
    if (!selectedTaskId) return;
    document.getElementById(`task-row-${selectedTaskId}`)?.scrollIntoView({ block: 'nearest' });
  }, [selectedTaskId]);

  const folderName = folder ? folder.split('/').filter(Boolean).pop() : null;

  const rowHandlers: TaskRowHandlers = {
    onCancel: (taskId) => void handleCancel(taskId),
    onRetry: (taskId) => void handleRetry(taskId),
    onAccept: (taskId) => void handleAccept(taskId),
    onBump: (taskId) => void handleBump(taskId),
    onView: (runId) => void handleView(runId),
    onMerge: (runId) => void handleMerge(runId),
    onToggleFollowUp: (taskId) => {
      setFollowUpFor(followUpFor === taskId ? null : taskId);
      setFollowUpText('');
    },
    onToggleEdit: (task: Task) => {
      setEditFor(editFor === task.id ? null : task.id);
      setEditText(task.prompt);
    },
    onDelete: (taskId) => void handleDelete(taskId),
    onDeleteWorkspace: (taskId) => setDeleteFor(taskId),
    onFollowUp: (taskId) => void handleFollowUp(taskId),
    onSaveEdit: (taskId) => void handleSaveEdit(taskId),
    onCloseEdit: () => setEditFor(null),
  };

  return (
    <section className="panel flex flex-col" aria-label="작업">
      <div className="panel-head">
        <h2 className="h-title">
          작업{' '}
          <span className="nums" style={{ color: 'var(--text-3)', fontWeight: 400 }}>
            {folder ? `${visibleTasks.length}/${tasks.length}` : tasks.length}
          </span>
        </h2>
        {folderName && (
          <button
            type="button"
            className="term-btn"
            onClick={() => setFolderFilter(null)}
            title="폴더 거르기 풀기"
          >
            폴더: <b style={{ color: 'var(--text-1)' }}>{folderName}</b> ✕
          </button>
        )}
      </div>

      {/* Filter bar. Only worth its space once the list is long enough to
          scroll past — below that, chips would be more chrome than help. */}
      {tasks.length > 4 && (
        <TaskFilterBar filter={filter} setFilter={setFilter} search={search} setSearch={setSearch} />
      )}

      <div className="flex flex-col">
        {tasks.length === 0 && (
          <div className="px-5 py-10 text-center">
            <p className="text-[14px] font-medium" style={{ color: 'var(--text-2)' }}>
              아직 맡긴 일이 없어요
            </p>
            <p className="mt-1 text-[12.5px]" style={{ color: 'var(--text-3)' }}>
              아래에 만들고 싶은 걸 적고 “일 맡기기”를 눌러보세요.
            </p>
          </div>
        )}
        {tasks.length > 0 && visibleTasks.length === 0 && (
          <p className="px-5 py-8 text-center text-[13px]" style={{ color: 'var(--text-3)' }}>
            {folderName ? `${folderName} 폴더에는 조건에 맞는 일이 없어요.` : '조건에 맞는 일이 없어요.'}
          </p>
        )}
        {visibleTasks.map((task, i) => (
          <TaskRow
            key={task.id}
            task={task}
            index={i}
            selected={selectedTaskId === task.id}
            onSelect={() => setSelectedTaskId(task.id)}
            runBriefs={runBriefs}
            now={now}
            shownRunId={shownRunId}
            blocked={blockedTaskIds.has(task.id)}
            isLatest={latestPerWorkspace.has(task.id)}
            cancelPending={cancelRequested.has(task.id)}
            retrying={retrying === task.id}
            accepting={accepting === task.id}
            merging={merging}
            submitting={submitting}
            followUpOpen={followUpFor === task.id}
            followUpText={followUpText}
            setFollowUpText={setFollowUpText}
            editOpen={editFor === task.id}
            editText={editText}
            setEditText={setEditText}
            handlers={rowHandlers}
          />
        ))}
      </div>

      {/* The input line sits under the list, as in a terminal (M54): the list
          is what the page is opened to read, and "n" jumps straight here. */}
      <div style={{ borderTop: '1px solid var(--line)' }}>
        <TaskComposer
          submitting={submitting}
          setSubmitting={setSubmitting}
          submitInFlight={submitInFlight}
          error={error}
          setError={setError}
          notice={notice}
        />
      </div>

      {deleteFor && (
        <Suspense fallback={null}>
          <DeleteWorkspaceDialog
            taskId={deleteFor}
            onClose={() => setDeleteFor(null)}
            onDeleted={() => {
              setDeleteFor(null);
              void loadTasks();
            }}
          />
        </Suspense>
      )}
    </section>
  );
}
