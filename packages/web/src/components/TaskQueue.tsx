import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { reasonForDisplay, type TaskStatus } from '@aiteam/shared';
import {
  acceptTask,
  cancelTask,
  createFollowUp,
  createTask,
  createTasksBatch,
  getRun,
  getRunPr,
  mergeRunPr,
  patchTask,
  retryTask,
  type RunPr,
  getWorkspaces,
  previewPlan,
  removeTask,
  type PlanPreview,
  type WorkspaceOptions,
} from '../api/client';
import { roleKo } from '../agents';
import { dayLabel } from '../format';
import { useRunStore } from '../store/runStore';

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

/** Sentinel select value that reveals the manual path input. */
const MANUAL = '__manual__';
/** Remembers the last picked folder so the next task defaults to it. */
const LAST_WORKSPACE_KEY = 'aiteam.lastWorkspace';

/** Status colours from the shared token set (see index.css). */
const STATUS_TOKEN: Record<TaskStatus, { fg: string; bg: string }> = {
  pending: { fg: 'var(--text-3)', bg: 'var(--surface-2)' },
  running: { fg: 'var(--accent-hi)', bg: 'var(--accent-dim)' },
  paused: { fg: 'var(--warn)', bg: 'var(--warn-dim)' },
  completed: { fg: 'var(--ok)', bg: 'var(--ok-dim)' },
  // Amber, not green and not red: the work is done and committed, it just
  // hasn't been signed off.
  'needs-review': { fg: 'var(--warn)', bg: 'var(--warn-dim)' },
  failed: { fg: 'var(--danger)', bg: 'var(--danger-dim)' },
  cancelled: { fg: 'var(--text-3)', bg: 'var(--surface-2)' },
};

const STATUS_LABEL: Record<TaskStatus, string> = {
  pending: '기다리는 중',
  running: '하는 중',
  paused: '쉬는 중',
  completed: '다 됐어요',
  'needs-review': '봐주세요',
  failed: '실패',
  cancelled: '취소함',
};

/**
 * Statuses whose recorded stop reason is still the current story. The reason
 * is cached per run, so once a task moves on (accepted, retried and finished)
 * the old "팀장이 수정을 요구했어요" must not hang under a 다 됐어요.
 */
const STOPPED: ReadonlySet<TaskStatus> = new Set(['paused', 'failed', 'cancelled', 'needs-review']);

/** Statuses whose row can still be cancelled — a finished/failed/already-cancelled task has nothing left to stop. */
const CANCELLABLE: ReadonlySet<TaskStatus> = new Set(['pending', 'running', 'paused']);

/**
 * Statuses that can be put back in the queue (M13). Not 'completed' — finished
 * work is extended with "여기에 더 만들기", not re-run.
 */
const RETRYABLE: ReadonlySet<TaskStatus> = new Set(['failed', 'cancelled', 'needs-review']);

/**
 * Human names for pipeline presets. The raw select used to show "feature-dev"
 * with no label at all — it read as a dead button, when it actually decides
 * which team members handle the task. The flow text spells out the team in
 * the same plain names used everywhere else (see agents.ts).
 */
const PRESET_KO: Record<string, { label: string; flow: string }> = {
  auto: { label: '알아서 정해주세요 (추천)', flow: '적어주신 내용을 보고 누가 맡을지 정해요' },
  'feature-dev': { label: '기능 만들기', flow: '기획자 → 서버 담당 → 테스트 담당 → 팀장' },
  'frontend-dev': { label: '화면 만들기', flow: '기획자 → 디자이너 → 화면 담당 → 팀장' },
  'build-fix': { label: '안 되는 것 고치기', flow: '기획자 → 환경 담당 → 팀장' },
};

/** Priority is a raw number in the DB; the form only offers "먼저" or 보통. */
const URGENT_PRIORITY = 10;

/**
 * Minimal work-queue UI: an add-task form + a list of queued/running/done
 * tasks. The scheduler (server/src/scheduler/index.ts) drains this queue on
 * its own — this component only does CRUD, same as the underlying routes.
 * Reacts to: task-queued/task-updated/task-started/task-completed (all
 * trigger a GET /api/tasks refetch via the store, see store/runStore.ts).
 */
export function TaskQueue() {
  const tasks = useRunStore((s) => s.tasks);
  const presets = useRunStore((s) => s.presets);
  const loadTasks = useRunStore((s) => s.loadTasks);
  const cancelRequested = useRunStore((s) => s.cancelRequested);
  const blockedTaskIds = useRunStore((s) => s.blockedTaskIds);

  const taskDraft = useRunStore((s) => s.taskDraft);
  const setTaskDraft = useRunStore((s) => s.setTaskDraft);
  const viewRun = useRunStore((s) => s.viewRun);
  const shownRunId = useRunStore((s) => s.currentRun?.id ?? null);

  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const promptRef = useRef<HTMLTextAreaElement>(null);

  // A scouted idea arrives here rather than going straight into the queue
  // (M26): it describes a program that doesn't exist yet, so the folder is the
  // one thing only the owner can supply. Filling the form and scrolling to it
  // asks that question instead of guessing at the answer.
  useEffect(() => {
    if (taskDraft == null) return;
    setPrompt(taskDraft);
    setSplitLines(false);
    setTaskDraft(null);
    promptRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    promptRef.current?.focus();
  }, [taskDraft, setTaskDraft]);
  const [preset, setPreset] = useState('');
  const [workspacePath, setWorkspacePath] = useState('');
  const [urgent, setUrgent] = useState(false);
  /** "한 줄에 하나씩" — split the textarea into one task per line (M15). */
  const [splitLines, setSplitLines] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  /** Task id whose prompt is being edited inline (pending tasks only). */
  const [editFor, setEditFor] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  /** Queue filter: status bucket + free-text search. */
  const [filter, setFilter] = useState<'all' | 'active' | 'done' | 'stopped'>('all');
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);
  /** Title/team/urgency are rarely touched — keep them out of the way. */
  const [showOptions, setShowOptions] = useState(false);

  // Folder pick-list: previously used paths + git repos found under home, so
  // an absolute path never has to be hunted down and typed by hand.
  const [workspaces, setWorkspaces] = useState<WorkspaceOptions>({ recent: [], discovered: [] });
  const [manualPath, setManualPath] = useState(false);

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

  // PR 정보: 완료된 작업만, runId 기준으로 한 번씩 조회한다.
  const [prs, setPrs] = useState<Record<string, RunPr>>({});
  const [merging, setMerging] = useState<string | null>(null);
  /**
   * Which runs have already been asked about. A ref, not `prs`, for two
   * reasons: `prs` in the dep array re-ran this whole loop on every single
   * resolution (N fetches settling meant N sweeps), and a run whose GET fails
   * never lands in `prs` at all — so it was re-requested on every task-list
   * refetch, which is every WebSocket event, forever.
   */
  const prAsked = useRef<Set<string>>(new Set());
  useEffect(() => {
    for (const t of tasks) {
      if (t.status !== 'completed' || !t.runId) continue;
      const rid = t.runId;
      if (prAsked.current.has(rid)) continue;
      prAsked.current.add(rid);
      getRunPr(rid)
        .then((pr) => pr && setPrs((prev) => ({ ...prev, [rid]: pr })))
        .catch(() => {
          // Let a transient failure be retried on the next list change.
          prAsked.current.delete(rid);
        });
    }
  }, [tasks]);

  /**
   * Why a stuck task is stuck (M12) — a stopped/failed/cancelled task's
   * `runs.lastPauseReason`, fetched per task. Diagnosing a multi-day stall
   * used to mean reading raw server logs directly; this is that same
   * information surfaced on the row.
   *
   * Cache key includes `updatedAt`, not just runId: unlike a finished task's
   * PR (which never changes once set), the SAME run can pause again for a
   * DIFFERENT reason after a resume — the task's updatedAt timestamp moving
   * is exactly the signal that the cached reason might now be stale.
   */
  const [reasons, setReasons] = useState<Record<string, string | null>>({});
  const reasonAsked = useRef<Set<string>>(new Set());
  useEffect(() => {
    for (const t of tasks) {
      if (!t.runId) continue;
      if (
        t.status !== 'paused' &&
        t.status !== 'failed' &&
        t.status !== 'cancelled' &&
        t.status !== 'needs-review'
      )
        continue;
      const key = `${t.runId}:${t.updatedAt}`;
      if (reasonAsked.current.has(key)) continue;
      reasonAsked.current.add(key);
      const rid = t.runId;
      getRun(rid)
        .then((run) => run && setReasons((prev) => ({ ...prev, [rid]: run.lastPauseReason })))
        .catch(() => {
          reasonAsked.current.delete(key);
        });
    }
  }, [tasks]);

  async function handleCancel(taskId: string) {
    setError(null);
    try {
      await cancelTask(taskId);
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const lineCount = prompt
    .split('\n')
    .map((l) => l.replace(/^\s*[-*·]\s*/, '').trim())
    .filter(Boolean).length;

  /**
   * The newest task in each workspace folder.
   *
   * "여기에 더 만들기" used to sit on every completed task, which quietly
   * produced wrong work: follow-ups all share one folder, so adding a feature
   * onto the FIRST task in a chain hands the agents that task's old context
   * even though later tasks have since rewritten the same files. Only the most
   * recent result actually describes what is on disk now, so only it offers
   * the button. `position` is the insertion counter, so the highest wins.
   */
  const latestPerWorkspace = useMemo(() => {
    const newest = new Map<string, { id: string; position: number }>();
    for (const t of tasks) {
      const seen = newest.get(t.workspacePath);
      if (!seen || t.position > seen.position) {
        newest.set(t.workspacePath, { id: t.id, position: t.position });
      }
    }
    return new Set([...newest.values()].map((v) => v.id));
  }, [tasks]);

  /** Status buckets the filter chips map onto. */
  const visibleTasks = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tasks.filter((t) => {
      const bucket =
        t.status === 'completed'
          ? 'done'
          : t.status === 'failed' || t.status === 'cancelled' || t.status === 'needs-review'
            ? 'stopped'
            : 'active';
      if (filter !== 'all' && filter !== bucket) return false;
      if (!q) return true;
      return (
        (t.title ?? '').toLowerCase().includes(q) ||
        t.prompt.toLowerCase().includes(q) ||
        t.workspacePath.toLowerCase().includes(q)
      );
    });
  }, [tasks, filter, search]);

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
      // Re-read the real state instead of faking it locally. This used to set
      // prNumber to null, which looked right until the next refetch replaced
      // it with the server's copy — where nothing had changed, because the
      // route wrote nothing down. Now the server records the merge and this
      // just asks it what happened (M34).
      const fresh = await getRunPr(runId);
      if (fresh) setPrs((prev) => ({ ...prev, [runId]: fresh }));
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMerging(null);
    }
  }

  useEffect(() => {
    let cancelled = false;
    getWorkspaces()
      .then((options) => {
        if (cancelled) return;
        setWorkspaces(options);
        // Default to the last folder used, else the most recent/active one.
        const remembered = localStorage.getItem(LAST_WORKSPACE_KEY);
        const all = [...options.recent, ...options.discovered];
        const preferred = all.find((w) => w.path === remembered) ?? all[0];
        if (preferred) setWorkspacePath((current) => current || preferred.path);
      })
      .catch(() => {
        // Discovery is a convenience — fall back to typing the path.
        if (!cancelled) setManualPath(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const effectivePreset = preset || 'auto';

  // Live "who will work on this" preview. Automatic assignment shouldn't be a
  // black box — the operator sees the team before queueing. Debounced because
  // it fires on every keystroke in the prompt box.
  const [plan, setPlan] = useState<PlanPreview | null>(null);
  useEffect(() => {
    if (effectivePreset !== 'auto' || !prompt.trim()) {
      setPlan(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      previewPlan(prompt.trim())
        .then((p) => !cancelled && setPlan(p))
        .catch(() => !cancelled && setPlan(null));
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [prompt, effectivePreset]);

  async function handleAdd() {
    if (!prompt.trim()) {
      setError('무엇을 만들지 적어주세요.');
      return;
    }
    if (!workspacePath.trim()) {
      setError('어느 폴더에서 작업할지 골라주세요.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      // 한 줄에 하나씩 모드: 여러 개를 한 번에 큐에 넣는다. 제목·긴급은 여러
      // 건에 그대로 복사하면 의미가 흐려지므로 이 모드에서는 쓰지 않는다.
      if (splitLines) {
        const prompts = prompt
          .split('\n')
          .map((l) => l.replace(/^\s*[-*·]\s*/, '').trim())
          .filter(Boolean);
        if (prompts.length === 0) {
          setError('내용이 있는 줄이 하나도 없어요.');
          return;
        }
        await createTasksBatch({
          prompts,
          workspacePath: workspacePath.trim(),
          preset: effectivePreset || undefined,
        });
        localStorage.setItem(LAST_WORKSPACE_KEY, workspacePath.trim());
        setTitle('');
        setPrompt('');
        setUrgent(false);
        await loadTasks();
        return;
      }

      await createTask({
        title: title.trim() || undefined,
        prompt: prompt.trim(),
        preset: effectivePreset || undefined,
        workspacePath: workspacePath.trim(),
        priority: urgent ? URGENT_PRIORITY : undefined,
      });
      // Keep the folder selected — queueing several tasks against one project
      // is the normal case, and re-picking it every time is the annoyance
      // this picker exists to remove.
      localStorage.setItem(LAST_WORKSPACE_KEY, workspacePath.trim());
      setTitle('');
      setPrompt('');
      setUrgent(false);
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleFollowUp(taskId: string) {
    if (!followUpText.trim()) return;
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

  return (
    <section className="panel flex flex-col">
      <div className="panel-head">
        <h2 className="h-title">할 일 목록</h2>
        {tasks.length > 0 && (
          <span className="chip nums">{tasks.length}개</span>
        )}
      </div>

      {/* The form is ordered the way a person thinks about it: what do I want,
          where does it go, hand it over. Title/team/urgency are real options
          but nobody needs them on the first try, so they live behind 더보기. */}
      <div className="flex flex-col gap-4 p-5" style={{ borderBottom: '1px solid var(--line)' }}>
        <div>
          <label className="mb-2 block h-label" htmlFor="task-prompt">
            무엇을 만들어 드릴까요?
          </label>
          <textarea
            id="task-prompt"
            ref={promptRef}
            className="field min-h-[92px] resize-y leading-relaxed"
            placeholder="예) 가계부 앱을 만들어줘. 날짜별로 쓴 돈을 적고, 이번 달 합계를 보여주면 좋겠어."
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              // ⌘/Ctrl+Enter hands it over without reaching for the mouse.
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleAdd();
              }
            }}
            disabled={submitting}
          />
          {/* Who picks this up shouldn't be a black box — say it in a sentence.
              Once a plan exists it becomes the useful, concrete line, so give
              it a little more presence than the placeholder hint. */}
          <div className="mt-2 flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
            <p
              className="flex min-w-0 flex-1 items-start gap-1.5 text-[12.5px] leading-relaxed"
              style={{ color: plan || effectivePreset !== 'auto' ? 'var(--text-2)' : 'var(--text-3)' }}
            >
              <span aria-hidden="true" style={{ opacity: 0.65 }}>
                {splitLines ? '📋' : plan || effectivePreset !== 'auto' ? '👥' : '💡'}
              </span>
              <span>
                {splitLines
                  ? `줄마다 하나씩, ${lineCount}개의 일로 나눠서 맡길게요.`
                  : effectivePreset !== 'auto'
                    ? `${PRESET_KO[effectivePreset]?.flow ?? ''} 순서로 일해요.`
                    : plan
                      ? `${plan.stages.map((s) => roleKo(s)).join(' → ')} 순서로 일할 것 같아요.`
                      : '적어주시면 누가 맡을지 여기서 알려드려요.'}
              </span>
            </p>

            {/* 밤에 할 일을 여러 개 몰아 넣는 게 이 도구의 실제 사용 패턴이라,
                한 건씩 제출을 반복하지 않도록 줄 단위로 쪼개는 스위치를 둔다. */}
            <label
              className="flex shrink-0 cursor-pointer select-none items-center gap-1.5 text-[12.5px]"
              style={{ color: splitLines ? 'var(--accent-hi)' : 'var(--text-3)' }}
            >
              <input
                type="checkbox"
                className="accent-[var(--accent)]"
                checked={splitLines}
                onChange={(e) => setSplitLines(e.target.checked)}
                disabled={submitting}
              />
              한 줄에 하나씩
            </label>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <label className="w-full h-label sm:w-auto" htmlFor="workspace-select">
            어느 폴더에 만들까요?
          </label>

          {manualPath ? (
            <input
              id="workspace-select"
              className="field min-w-[180px] flex-1 font-mono text-xs"
              placeholder="폴더 주소를 붙여넣어 주세요 (예: /Users/이름/projects/myapp)"
              value={workspacePath}
              onChange={(e) => setWorkspacePath(e.target.value)}
              disabled={submitting}
              autoFocus
            />
          ) : (
            <select
              id="workspace-select"
              className="field min-w-[180px] flex-1"
              value={workspacePath}
              onChange={(e) => {
                if (e.target.value === MANUAL) {
                  setManualPath(true);
                  setWorkspacePath('');
                  return;
                }
                setWorkspacePath(e.target.value);
              }}
              disabled={submitting}
            >
              {workspaces.recent.length === 0 && workspaces.discovered.length === 0 && (
                <option value="">프로젝트를 찾는 중…</option>
              )}
              {workspaces.recent.length > 0 && (
                <optgroup label="최근 사용">
                  {workspaces.recent.map((w) => (
                    <option key={w.path} value={w.path}>
                      {w.name} — {w.display}
                    </option>
                  ))}
                </optgroup>
              )}
              {workspaces.discovered.length > 0 && (
                <optgroup label="내 프로젝트">
                  {workspaces.discovered.map((w) => (
                    <option key={w.path} value={w.path}>
                      {w.name} — {w.display}
                    </option>
                  ))}
                </optgroup>
              )}
              <option value={MANUAL}>목록에 없어요 (직접 입력)</option>
            </select>
          )}

          {manualPath && (
            <button
              type="button"
              className="btn-ghost shrink-0"
              onClick={() => {
                setManualPath(false);
                setWorkspacePath(workspaces.recent[0]?.path ?? workspaces.discovered[0]?.path ?? '');
              }}
              disabled={submitting}
            >
              목록에서 고르기
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            className="btn-quiet"
            onClick={() => setShowOptions((v) => !v)}
            aria-expanded={showOptions}
          >
            이름·순서·팀 정하기
            <span aria-hidden="true" style={{ opacity: 0.7 }}>
              {showOptions ? '▴' : '▾'}
            </span>
          </button>

          <button
            type="button"
            className="btn-primary shrink-0"
            onClick={handleAdd}
            disabled={submitting}
            title="⌘/Ctrl + Enter 로도 맡길 수 있어요"
          >
            {submitting ? '맡기는 중…' : '일 맡기기'}
          </button>
        </div>

        {showOptions && (
          <div
            className="anim-rise flex flex-col gap-3 p-4"
            style={{
              borderRadius: 'var(--r-md)',
              border: '1px solid var(--line)',
              background: 'rgba(255,255,255,0.022)',
            }}
          >
            <div className="flex flex-wrap items-center gap-2.5">
              <label
                className="w-full shrink-0 text-[12.5px] sm:w-28"
                style={{ color: 'var(--text-3)' }}
                htmlFor="task-title"
              >
                일 이름
              </label>
              <input
                id="task-title"
                className="field min-w-[180px] flex-1"
                placeholder="안 적으면 내용 앞부분을 이름으로 써요"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                disabled={submitting}
              />
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <label
                className="w-full shrink-0 text-[12.5px] sm:w-28"
                style={{ color: 'var(--text-3)' }}
                htmlFor="preset-select"
              >
                누가 맡을까요
              </label>
              <select
                id="preset-select"
                className="field min-w-[180px] flex-1"
                value={effectivePreset}
                onChange={(e) => setPreset(e.target.value)}
                disabled={submitting}
              >
                <option value="auto">{PRESET_KO.auto.label}</option>
                {presets.map((p) => (
                  <option key={p.name} value={p.name}>
                    {PRESET_KO[p.name]?.label ?? p.name}
                  </option>
                ))}
              </select>
            </div>

            <label
              className="flex cursor-pointer items-center gap-2.5 text-[12.5px]"
              style={{ color: 'var(--text-2)' }}
            >
              <input
                type="checkbox"
                className="h-4 w-4 shrink-0 rounded"
                style={{ accentColor: 'var(--accent)' }}
                checked={urgent}
                onChange={(e) => setUrgent(e.target.checked)}
                disabled={submitting}
              />
              기다리는 일보다 이걸 먼저 해주세요
            </label>
          </div>
        )}

        {notice && !error && (
          <p
            className="flex items-start gap-2 p-3 text-[13px]"
            style={{ borderRadius: 'var(--r-md)', background: 'var(--ok-dim)', color: 'var(--ok)' }}
            role="status"
          >
            <span aria-hidden="true">✓</span>
            {notice}
          </p>
        )}

        {error && (
          <p
            className="flex items-start gap-2 p-3 text-[13px]"
            style={{
              borderRadius: 'var(--r-md)',
              background: 'var(--danger-dim)',
              border: '1px solid rgba(242,112,127,0.28)',
              color: '#ffd9de',
            }}
            role="alert"
          >
            <span aria-hidden="true">⚠</span>
            {error}
          </p>
        )}
      </div>

      {/* Filter bar. Only worth its space once the list is long enough to
          scroll past — below that, chips would be more chrome than help. */}
      {tasks.length > 4 && (
        <div
          className="flex flex-wrap items-center gap-2 px-5 py-3"
          style={{ borderBottom: '1px solid var(--line)' }}
        >
          {(
            [
              ['all', '전체'],
              ['active', '진행 중'],
              ['done', '끝난 것'],
              ['stopped', '멈춘 것'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="chip"
              style={
                filter === key
                  ? ({ '--chip-fg': 'var(--accent-hi)', '--chip-bg': 'var(--accent-dim)' } as React.CSSProperties)
                  : undefined
              }
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
          <input
            className="field ml-auto max-w-[220px] flex-1 py-1.5 text-[13px]"
            style={{ minWidth: 130 }}
            placeholder="내용·폴더로 찾기"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="할 일 검색"
          />
        </div>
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
          <div
            key={task.id}
            className="group row"
            style={i > 0 ? { borderTop: '1px solid var(--line)' } : undefined}
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              {/* The floor on the title's width is what makes a busy row wrap
                  its buttons onto a second line instead of squeezing the
                  title into a two-word column. */}
              <div className="min-w-[min(100%,240px)] flex-1">
                <div className="flex min-w-0 items-center gap-2">
                  {task.parentTaskId && (
                    <span
                      className="shrink-0 text-[13px]"
                      style={{ color: 'var(--accent)' }}
                      title="이어서 맡긴 일이에요"
                    >
                      ↳
                    </span>
                  )}
                  {/* Wraps instead of truncating. It was cut at 60 characters
                      AND clipped by CSS, so a task queued from a paragraph-long
                      prompt showed a fragment ending mid-word with no way to
                      read the rest — the row is the only place the request is
                      written down. Three lines is enough for any realistic
                      prompt while keeping rows scannable; the title attribute
                      still holds the whole thing. */}
                  <span
                    className="line-clamp-3 break-words text-[14px] font-medium leading-snug"
                    style={{ color: 'var(--text-1)' }}
                    title={task.title || task.prompt}
                  >
                    {task.title || task.prompt}
                  </span>
                </div>
                {/* Only the folder name — the full path is noise in a list, and
                    it's already chosen right above. */}
                <div
                  className="mt-1 truncate text-[12px]"
                  style={{ color: 'var(--text-3)' }}
                  title={`${task.workspacePath} · ${new Date(task.updatedAt).toLocaleString('ko-KR')}`}
                >
                  📁 {task.workspacePath.split('/').pop()}
                  <span style={{ color: 'var(--text-4)' }}> · {dayLabel(task.updatedAt)}</span>
                  {task.status === 'pending' && task.priority >= URGENT_PRIORITY && (
                    <span style={{ color: 'var(--accent-hi)' }}> · 먼저</span>
                  )}
                </div>
                {/* Why a stuck task is stuck, in the agent's own words — see
                    the `reasons` effect above. Only ever shown for a task
                    that's actually stopped, and only once there's something
                    to say (a task that's simply waiting in line has no
                    reason yet). */}
                {task.runId && reasons[task.runId] && STOPPED.has(task.status) && (
                  <div
                    className="mt-1 flex items-start gap-1 text-[12px] leading-snug"
                    style={{ color: 'var(--warn)' }}
                    title={reasons[task.runId] ?? undefined}
                  >
                    <span aria-hidden="true" className="shrink-0">
                      ⚠
                    </span>
                    <span className="line-clamp-2">{reasonForDisplay(reasons[task.runId])}</span>
                  </div>
                )}
              </div>

              {/* M17: this one isn't waiting its turn — the scheduler is
                  holding it back because something earlier in the same folder
                  failed. Without saying so, a held task is indistinguishable
                  from a queued one and the owner waits all night for work that
                  is never going to start. */}
              {blockedTaskIds.has(task.id) && (
                <span
                  className="chip shrink-0"
                  style={
                    { '--chip-fg': 'var(--warn)', '--chip-bg': 'var(--warn-dim)' } as React.CSSProperties
                  }
                  title="같은 폴더의 앞선 작업이 실패해서 멈춰 있어요. 그 작업을 다시 시도하거나 목록에서 지우면 이어서 진행돼요."
                >
                  ⏸ 앞 작업 때문에 대기
                </span>
              )}

              <span
                className="chip"
                style={
                  {
                    '--chip-fg': STATUS_TOKEN[task.status].fg,
                    '--chip-bg': STATUS_TOKEN[task.status].bg,
                  } as React.CSSProperties
                }
              >
                <span className={`chip-dot ${task.status === 'running' ? 'animate-pulse' : ''}`} />
                {STATUS_LABEL[task.status]}
              </span>

              {/* M12: stop a task that's still going. Immediate for a queued/
                  napping one; for a running one it asks the in-flight session
                  to interrupt and shows a busy state until the real status
                  (from a task-updated/task-completed event) replaces it. */}
              {CANCELLABLE.has(task.status) && (
                <button
                  type="button"
                  className="btn-ghost shrink-0"
                  onClick={() => handleCancel(task.id)}
                  disabled={cancelRequested.has(task.id)}
                  title={
                    task.status === 'running'
                      ? '지금 하는 일을 멈춰요'
                      : '이 일을 취소해요 (지금까지 만든 파일은 그대로 남아요)'
                  }
                >
                  {cancelRequested.has(task.id) ? '취소하는 중…' : '취소'}
                </button>
              )}

              {/* M13: put a stopped task back in the queue. Resumes where it
                  stopped (finished stages are skipped), so this is cheap even
                  for a long pipeline that died near the end. */}
              {RETRYABLE.has(task.status) && (
                <button
                  type="button"
                  className="btn-ghost shrink-0"
                  onClick={() => handleRetry(task.id)}
                  disabled={retrying === task.id}
                  title="멈춘 지점부터 이어서 다시 해요 (이미 끝난 단계는 건너뛰어요)"
                >
                  {retrying === task.id ? '다시 넣는 중…' : '다시 시도'}
                </button>
              )}

              {/* M46: a 봐주세요 is often a list of [사소] nits on finished
                  work. Retrying spends tokens on them; this says "fine". */}
              {task.status === 'needs-review' && (
                <button
                  type="button"
                  className="btn-ghost shrink-0"
                  onClick={() => handleAccept(task.id)}
                  disabled={accepting === task.id}
                  title="팀장의 지적을 확인했고, 이대로 끝난 걸로 할게요"
                >
                  {accepting === task.id ? '처리하는 중…' : '이대로 괜찮아요'}
                </button>
              )}

              {/* Waiting in line behind others — move it to the front. */}
              {task.status === 'pending' && task.priority < URGENT_PRIORITY && (
                <button
                  type="button"
                  className="btn-quiet shrink-0"
                  onClick={() => handleBump(task.id)}
                  title="기다리는 다른 일보다 먼저 하게 해요"
                >
                  먼저 하기
                </button>
              )}

              {/* What the team said while doing this one — opens in the chat. */}
              {task.runId && task.runId !== shownRunId && (
                <button
                  type="button"
                  className="btn-quiet shrink-0"
                  onClick={() => handleView(task.runId!)}
                  title="이 일을 하면서 팀이 나눈 대화와 결과를 오른쪽에서 봐요"
                >
                  대화 보기
                </button>
              )}

              {/* The pipeline only ever opens a PR — landing it on the default
                  branch is this one deliberate click. "PR"/"머지"/"브랜치" are
                  the words we hide here: 확인하고, 반영한다. */}
              {task.runId && prs[task.runId]?.prNumber && (
                <>
                  <a
                    className="btn-ghost shrink-0"
                    href={prs[task.runId]!.prUrl ?? '#'}
                    target="_blank"
                    rel="noreferrer"
                    title="새 창에서 바뀐 부분을 하나하나 볼 수 있어요"
                  >
                    바뀐 내용 보기
                  </a>
                  {/* Once it is landed the button stops being a button (M34).
                      It used to reappear on every refresh, because the merge
                      was recorded on GitHub and nowhere else — so the queue
                      kept asking the owner to do something already done. */}
                  {prs[task.runId]!.prMergedAt ? (
                    <span
                      className="shrink-0 self-center text-[12.5px]"
                      style={{ color: 'var(--ok)' }}
                      title={`${new Date(prs[task.runId]!.prMergedAt!).toLocaleString('ko-KR')}에 반영했어요`}
                    >
                      ✓ 반영됨
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="btn-primary shrink-0 px-3 py-1.5 text-[13px]"
                      style={{ minHeight: 34 }}
                      onClick={() => handleMerge(task.runId!)}
                      disabled={merging === task.runId}
                      title="확인한 변경 내용을 진짜 프로젝트에 합쳐요"
                    >
                      {merging === task.runId ? '반영 중…' : '이대로 반영하기'}
                    </button>
                  )}
                </>
              )}

              {/* Finished work can be extended: the result is remembered, so a
                  new feature starts with the previous context already attached.
                  Only on the newest task of this folder — see
                  latestPerWorkspace for why an older one would build on a
                  description of files that have since changed. */}
              {task.status === 'completed' && latestPerWorkspace.has(task.id) && (
                <button
                  type="button"
                  className="btn-ghost shrink-0"
                  onClick={() => {
                    setFollowUpFor(followUpFor === task.id ? null : task.id);
                    setFollowUpText('');
                  }}
                  aria-expanded={followUpFor === task.id}
                >
                  여기에 더 만들기
                </button>
              )}

              {/* Not started yet, so the wording can still be fixed — a typo
                  used to mean deleting the row and retyping the whole thing. */}
              {task.status === 'pending' && (
                <button
                  type="button"
                  className="btn-ghost shrink-0"
                  onClick={() => {
                    setEditFor(editFor === task.id ? null : task.id);
                    setEditText(task.prompt);
                  }}
                  aria-expanded={editFor === task.id}
                  title="아직 시작 전이라 내용을 고칠 수 있어요"
                >
                  내용 고치기
                </button>
              )}

              {/* Kept quiet until hover, but ALSO revealed on keyboard focus —
                  opacity-0 alone made these two buttons invisible to anyone
                  tabbing through, including the destructive one. */}
              {task.status !== 'running' && (
                <button
                  type="button"
                  className="btn-quiet shrink-0 opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
                  onClick={() => handleDelete(task.id)}
                  title="이 목록에서만 지워요. 만들어진 파일은 그대로 남아요"
                >
                  목록에서 지우기
                </button>
              )}
              <button
                type="button"
                className="btn-quiet shrink-0 opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
                style={{ color: 'var(--text-3)' }}
                onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--danger)')}
                onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--text-3)')}
                onFocus={(e) => (e.currentTarget.style.color = 'var(--danger)')}
                onBlur={(e) => (e.currentTarget.style.color = 'var(--text-3)')}
                onClick={() => setDeleteFor(task.id)}
                title="만들어진 폴더를 통째로 휴지통으로 보내요"
              >
                결과물 삭제
              </button>
            </div>

            {followUpFor === task.id && (
              <div
                className="anim-rise mt-3 flex flex-wrap items-start gap-2.5 pl-3.5"
                style={{ borderLeft: '2px solid var(--accent-dim)' }}
              >
                <textarea
                  className="field min-h-[60px] min-w-[200px] flex-1 resize-y"
                  placeholder="여기에 뭘 더 넣을까요? 앞에서 만든 내용은 팀이 이미 알고 있어요."
                  value={followUpText}
                  onChange={(e) => setFollowUpText(e.target.value)}
                  disabled={submitting}
                  autoFocus
                />
                <button
                  type="button"
                  className="btn-primary shrink-0"
                  onClick={() => handleFollowUp(task.id)}
                  disabled={submitting || !followUpText.trim()}
                >
                  {submitting ? '맡기는 중…' : '이어서 맡기기'}
                </button>
              </div>
            )}

            {editFor === task.id && (
              <div
                className="anim-rise mt-3 flex flex-wrap items-start gap-2.5 pl-3.5"
                style={{ borderLeft: '2px solid var(--warn-dim)' }}
              >
                <textarea
                  className="field min-h-[60px] min-w-[200px] flex-1 resize-y"
                  value={editText}
                  onChange={(e) => setEditText(e.target.value)}
                  autoFocus
                />
                <button
                  type="button"
                  className="btn-primary shrink-0"
                  onClick={() => handleSaveEdit(task.id)}
                  disabled={!editText.trim() || editText.trim() === task.prompt}
                >
                  고치기
                </button>
                <button type="button" className="btn-ghost shrink-0" onClick={() => setEditFor(null)}>
                  그만두기
                </button>
              </div>
            )}
          </div>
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
