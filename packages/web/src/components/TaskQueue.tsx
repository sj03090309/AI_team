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
import { useJourneyStore } from '../store/journeyStore';
import { useRunStore } from '../store/runStore';
import { useTermUi } from './term/termUiStore';
import { groupRows, retryableIds, visibleRows, type GroupView } from './taskQueue/queueGroups';
import { TaskComposer } from './taskQueue/TaskComposer';
import { TaskRow } from './taskQueue/TaskRow';
import type { TaskRowHandlers } from './taskQueue/TaskRowActions';
import { canFollowUp, latestTaskPerWorkspace, moveSelection, RETRYABLE, URGENT_PRIORITY } from './taskQueue/taskQueueModel';
import { useQueueRows } from './taskQueue/useQueueRows';
import { useStageProgress } from './taskQueue/useStageProgress';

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

const GROUP_COLOR: Record<'mine' | 'run' | 'wait' | 'done', string> = {
  mine: 'var(--warn)',
  run: 'var(--accent)',
  wait: 'var(--text-3)',
  done: 'var(--text-3)',
};

/** Elements Enter already means something on — the page-wide Enter must leave them alone. */
const OWN_ENTER = 'button, a, summary, select, [role="button"], [role="option"], [role="dialog"]';

/**
 * The work list (M55): four groups — 내 차례, 진행 중, 대기, 끝남 — one line
 * per task, and the add-task line under them. The scheduler (server/src/
 * scheduler/index.ts) drains the queue on its own; this component only does
 * CRUD, same as the underlying routes. It reacts to the task events through
 * the store (every one triggers a GET /api/tasks refetch, see runStore.ts).
 *
 * The line itself is taskQueue/TaskRow and the form taskQueue/TaskComposer;
 * this component owns what they share — the one-at-a-time submission flag,
 * the error/notice line, which row has an inline box open — and the keyboard.
 */
export function TaskQueue() {
  const tasks = useRunStore((s) => s.tasks);
  const loadTasks = useRunStore((s) => s.loadTasks);
  const hydrate = useRunStore((s) => s.hydrate);
  const hydrated = useRunStore((s) => s.hydrated);
  const quota = useRunStore((s) => s.quota);
  const cancelRequested = useRunStore((s) => s.cancelRequested);
  const runBriefs = useRunStore((s) => s.runBriefs);

  const folderFilter = useRunStore((s) => s.folderFilter);
  const selectedTaskId = useRunStore((s) => s.selectedTaskId);
  const setSelectedTaskId = useRunStore((s) => s.setSelectedTaskId);
  const armedKey = useRunStore((s) => s.armedKey);
  const setArmedKey = useRunStore((s) => s.setArmedKey);
  const doneOpen = useTermUi((s) => s.doneOpen);
  const setDoneOpen = useTermUi((s) => s.setDoneOpen);
  const setPaletteOpen = useTermUi((s) => s.setPaletteOpen);

  const [submitting, setSubmitting] = useState(false);
  const submitInFlight = useRef(false);
  /** Task id whose prompt is being edited inline (pending tasks only). */
  const [editFor, setEditFor] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [error, setError] = useState<string | null>(null);

  // "기능 추가": which finished task the inline follow-up box is open for.
  const [followUpFor, setFollowUpFor] = useState<string | null>(null);
  const [followUpText, setFollowUpText] = useState('');

  /** Task whose workspace the destructive-delete dialog is open for. */
  const [deleteFor, setDeleteFor] = useState<string | null>(null);
  /** Task id whose retry request is still in flight (M13). */
  const [retrying, setRetrying] = useState<string | null>(null);
  /** True while "전부 다시 시도" is walking its list. */
  const [retryingAll, setRetryingAll] = useState(false);
  /** Task id whose "받아들이기" is in flight (M46). */
  const [accepting, setAccepting] = useState<string | null>(null);
  /** A one-off note after an action that succeeded with something to say (e.g. the PR it opened). */
  const [notice, setNotice] = useState<string | null>(null);
  // Said once, then out of the way — it sits above the form, not on the row.
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 8000);
    return () => clearTimeout(t);
  }, [notice]);

  // Minute resolution is all "N분째" needs.
  const now = useNow(60_000);
  /** runId whose "이대로 반영하기" is in flight. */
  const [merging, setMerging] = useState<string | null>(null);

  const progress = useStageProgress(tasks, runBriefs);
  const rows = useQueueRows(progress);

  /** The newest task in each workspace folder — see latestTaskPerWorkspace. */
  const latestPerWorkspace = useMemo(() => latestTaskPerWorkspace(tasks), [tasks]);

  // A folder picked in the tabs that no longer has tasks would hide everything.
  const folder = folderFilter && tasks.some((t) => t.workspacePath === folderFilter) ? folderFilter : null;

  const groups = useMemo(() => groupRows(rows, folder, doneOpen), [rows, folder, doneOpen]);

  async function handleCancel(taskId: string) {
    setError(null);
    try {
      await cancelTask(taskId);
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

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

  /**
   * One press for everything in 내 차례 that can be retried (moved here from
   * the briefing). Deliberately leaves out 올리면 끝: retrying is local and
   * reversible — the worst case is tokens spent on this machine — while landing
   * a change goes onto a branch shared with others, and "all of them" is not
   * the frame in which to land changes nobody has looked at.
   */
  async function handleRetryAll(ids: string[]) {
    setError(null);
    setRetryingAll(true);
    let failed = 0;
    let lastReason = '';
    for (const id of ids) {
      try {
        await retryTask(id);
      } catch (err) {
        failed += 1;
        lastReason = err instanceof Error ? err.message : String(err);
      }
    }
    setRetryingAll(false);
    await loadTasks();
    if (failed > 0) setError(`${ids.length}개 중 ${failed}개는 다시 시도하지 못했어요. ${lastReason}`);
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

  function toggleDone() {
    if (doneOpen && selectedTaskId && rows.some((r) => r.group === 'done' && r.task.id === selectedTaskId)) {
      setSelectedTaskId(null);
    }
    setDoneOpen(!doneOpen);
  }

  // The keyboard (M54, M55). j/k move a cursor over the drawn rows — the open
  // row is the cursor row — enter opens its journey, n jumps to the form and /
  // to the palette. "a" and "r" need a second press: accepting can open a PR
  // and retrying spends the usage window, so one stray keystroke must never do
  // either.
  const visibleTasks = useMemo(() => visibleRows(groups).map((r) => r.task), [groups]);
  const keyState = useRef({ visibleTasks, selectedTaskId, armedKey, deleteFor });
  keyState.current = { visibleTasks, selectedTaskId, armedKey, deleteFor };
  const keyActions = useRef({ handleAccept, handleRetry });
  keyActions.current = { handleAccept, handleRetry };

  useEffect(() => {
    function focusComposer(): boolean {
      const el = document.getElementById('task-composer-input');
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
      // A dialog (delete, palette, journey) owns the keyboard while it is open.
      if (st.deleteFor || useTermUi.getState().paletteOpen || useJourneyStore.getState().openTaskId) return;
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
          // On a button or link Enter already does that control's own thing.
          if (!selected || target?.closest(OWN_ENTER)) return;
          useJourneyStore.getState().open(selected.id);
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
          if (!focusComposer()) return;
          break;
        case '/':
          useTermUi.getState().setPaletteOpen(true);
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

  const rowHandlers: TaskRowHandlers = {
    onCancel: (taskId) => void handleCancel(taskId),
    onRetry: (taskId) => void handleRetry(taskId),
    onAccept: (taskId) => void handleAccept(taskId),
    onBump: (taskId) => void handleBump(taskId),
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

  /** Nothing came back at all: the first fetch failed, not "you have no tasks". */
  const loadFailed = hydrated && tasks.length === 0 && quota === null;

  function renderGroup(g: GroupView) {
    const color = GROUP_COLOR[g.key];
    const retryable = g.key === 'mine' ? retryableIds(g) : [];
    const head = (
      <>
        <span className="font-bold" style={{ color }}>
          {g.label} <span className="nums">{g.rows.length}</span>
        </span>
        <span className="text-[12px]" style={{ color: 'var(--text-3)' }}>
          {g.key === 'done' ? (doneOpen ? '접기 ▴' : '펼치기 ▾') : g.hint}
        </span>
      </>
    );
    return (
      <section key={g.key} aria-labelledby={`group-${g.key}`}>
        <div
          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-1"
          style={{ borderBottom: '1px solid var(--line)' }}
        >
          <h2 id={`group-${g.key}`} className="min-w-0 text-[13px] font-normal">
            {g.key === 'done' ? (
              <button
                type="button"
                className="flex min-h-[36px] items-baseline gap-3 text-left"
                aria-expanded={doneOpen}
                onClick={toggleDone}
              >
                {head}
              </button>
            ) : (
              <span className="flex min-h-[36px] items-baseline gap-3 py-2">{head}</span>
            )}
          </h2>
          {retryable.length > 1 && (
            <button
              type="button"
              className="term-btn"
              onClick={() => void handleRetryAll(retryable)}
              disabled={retryingAll}
              title="멈춘 곳부터 이어서 다시 해요. 사용량을 써요."
            >
              {retryingAll ? '맡기는 중…' : `${retryable.length}개 전부 다시 시도`}
            </button>
          )}
        </div>
        {g.shown.length > 0 && (
          <ul role="list" className="flex flex-col">
            {g.shown.map((row) => {
              const task = row.task;
              return (
                <TaskRow
                  key={task.id}
                  row={row}
                  selected={selectedTaskId === task.id}
                  onSelect={() => setSelectedTaskId(selectedTaskId === task.id ? null : task.id)}
                  onOpen={(id) => useJourneyStore.getState().open(id)}
                  runBriefs={runBriefs}
                  now={now}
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
              );
            })}
          </ul>
        )}
        {g.hiddenCount > 0 && (
          <button
            type="button"
            className="block w-full px-3 py-2 text-left text-[13px] max-md:min-h-[40px]"
            style={{ color: 'var(--text-3)', paddingLeft: 44 }}
            onClick={() => setPaletteOpen(true)}
          >
            외 {g.hiddenCount}개 — <kbd className="kbd">/</kbd> 로 찾기
          </button>
        )}
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-4" aria-label="작업">
      {loadFailed ? (
        <div className="flex flex-col items-start gap-3 px-3 py-8" role="alert">
          <p className="text-[14px] font-medium" style={{ color: 'var(--text-1)' }}>
            <span aria-hidden="true" style={{ color: 'var(--danger)' }}>
              ✕{' '}
            </span>
            서버에 연결하지 못했어요
          </p>
          <p className="text-[13px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
            aiteam이 켜져 있는지 확인한 뒤 다시 불러와 주세요.
          </p>
          <button type="button" className="term-btn" onClick={() => void hydrate().catch(() => {})}>
            다시 불러오기
          </button>
        </div>
      ) : !hydrated ? (
        <div className="flex flex-col gap-2 px-3 py-2" aria-hidden="true">
          {[0, 1, 2].map((i) => (
            <div key={i} className="skeleton h-[28px]" />
          ))}
        </div>
      ) : tasks.length === 0 ? (
        <div className="px-3 py-10 text-center">
          <p className="text-[14px] font-medium" style={{ color: 'var(--text-2)' }}>
            아직 맡긴 일이 없어요
          </p>
          <p className="mt-1 text-[13px]" style={{ color: 'var(--text-3)' }}>
            아래 입력줄에 만들고 싶은 걸 적고 Enter를 눌러보세요.
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-4">{groups.map(renderGroup)}</div>
      )}

      {/* The input line sits under the list, as in a terminal: the list is what
          the page is opened to read, and "n" jumps straight here. */}
      <TaskComposer
        submitting={submitting}
        setSubmitting={setSubmitting}
        submitInFlight={submitInFlight}
        error={error}
        setError={setError}
        notice={notice}
      />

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
