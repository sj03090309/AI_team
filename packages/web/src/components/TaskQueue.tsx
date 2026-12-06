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

  /** Status buckets the filter chips map onto. */
  const visibleTasks = useMemo(() => filterTasks(tasks, filter, search), [tasks, filter, search]);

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
    <section className="panel flex flex-col">
      <div className="panel-head">
        <h2 className="h-title">할 일 목록</h2>
        {tasks.length > 0 && (
          <span className="chip nums">{tasks.length}개</span>
        )}
      </div>

      <TaskComposer
        submitting={submitting}
        setSubmitting={setSubmitting}
        submitInFlight={submitInFlight}
        error={error}
        setError={setError}
        notice={notice}
      />

      {/* Filter bar. Only worth its space once the list is long enough to
          scroll past — below that, chips would be more chrome than help. */}
      {tasks.length > 4 && (
        <TaskFilterBar filter={filter} setFilter={setFilter} search={search} setSearch={setSearch} />
      )}

      <div className="flex flex-col">
        {tasks.length === 0 && (
          <div className="px-5 py-10 text-center">
            <p className="text-[26px]" aria-hidden="true">
              🗂️
            </p>
            <p className="mt-2 text-[14px] font-medium" style={{ color: 'var(--text-2)' }}>
              아직 맡긴 일이 없어요
            </p>
            <p className="mt-1 text-[12.5px]" style={{ color: 'var(--text-3)' }}>
              위에 만들고 싶은 걸 적고 “일 맡기기”를 눌러보세요.
            </p>
          </div>
        )}
        {tasks.length > 0 && visibleTasks.length === 0 && (
          <p className="px-5 py-8 text-center text-[13px]" style={{ color: 'var(--text-3)' }}>
            조건에 맞는 일이 없어요.
          </p>
        )}
        {visibleTasks.map((task, i) => (
          <TaskRow
            key={task.id}
            task={task}
            index={i}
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
