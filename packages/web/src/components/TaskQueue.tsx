import { useEffect, useRef, useState } from 'react';
import type { TaskStatus } from '@aiteam/shared';
import {
  createFollowUp,
  createTask,
  getRunPr,
  mergeRunPr,
  type RunPr,
  getWorkspaces,
  previewPlan,
  removeTask,
  type PlanPreview,
  type WorkspaceOptions,
} from '../api/client';
import { roleKo } from '../agents';
import { DeleteWorkspaceDialog } from './DeleteWorkspaceDialog';
import { useRunStore } from '../store/runStore';

/** Sentinel select value that reveals the manual path input. */
const MANUAL = '__manual__';
/** Remembers the last picked folder so the next task defaults to it. */
const LAST_WORKSPACE_KEY = 'aiteam.lastWorkspace';

const STATUS_DOT: Record<TaskStatus, string> = {
  pending: 'bg-slate-500',
  running: 'bg-violet-300',
  paused: 'bg-violet-400',
  completed: 'bg-teal-300',
  failed: 'bg-red-400',
};

const STATUS_LABEL: Record<TaskStatus, string> = {
  pending: '기다리는 중',
  running: '하는 중',
  paused: '쉬는 중',
  completed: '다 됐어요',
  failed: '실패',
};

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

  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [preset, setPreset] = useState('');
  const [workspacePath, setWorkspacePath] = useState('');
  const [urgent, setUrgent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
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

  async function handleMerge(runId: string) {
    setMerging(runId);
    setError(null);
    try {
      await mergeRunPr(runId);
      setPrs((prev) => ({ ...prev, [runId]: { ...prev[runId], prNumber: null } }));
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
    try {
      await removeTask(id);
      await loadTasks();
    } catch {
      // Non-fatal: the row will just linger until the next successful refetch/event.
    }
  }

  return (
    <section className="panel flex flex-col">
      <div className="border-b border-white/[0.06] px-5 py-3">
        <h2 className="h-label">할 일 목록</h2>
      </div>

      {/* The form is ordered the way a person thinks about it: what do I want,
          where does it go, hand it over. Title/team/urgency are real options
          but nobody needs them on the first try, so they live behind 더보기. */}
      <div className="flex flex-col gap-3 border-b border-white/[0.06] p-4">
        <div>
          <label className="mb-1.5 block text-[13px] text-slate-300" htmlFor="task-prompt">
            무엇을 만들어 드릴까요?
          </label>
          <textarea
            id="task-prompt"
            className="field min-h-[76px] w-full resize-y"
            placeholder="예) 가계부 앱을 만들어줘. 날짜별로 쓴 돈을 적고, 이번 달 합계를 보여주면 좋겠어."
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            disabled={submitting}
          />
          {/* Who picks this up shouldn't be a black box — say it in a sentence. */}
          <p className="mt-1.5 text-[12px] text-slate-500">
            {effectivePreset !== 'auto'
              ? `${PRESET_KO[effectivePreset]?.flow ?? ''} 순서로 일해요.`
              : plan
                ? `${plan.stages.map((s) => roleKo(s)).join(' → ')} 순서로 일할 것 같아요.`
                : '적어주시면 누가 맡을지 여기서 알려드려요.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="w-full text-[13px] text-slate-300 sm:w-auto" htmlFor="workspace-select">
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

        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            className="text-[12px] text-slate-500 transition hover:text-slate-300"
            onClick={() => setShowOptions((v) => !v)}
            aria-expanded={showOptions}
          >
            {showOptions ? '설정 접기 ▴' : '이름·순서·팀 정하기 ▾'}
          </button>

          <button type="button" className="btn-primary shrink-0" onClick={handleAdd} disabled={submitting}>
            {submitting ? '맡기는 중…' : '일 맡기기'}
          </button>
        </div>

        {showOptions && (
          <div className="flex flex-col gap-2.5 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
            <div className="flex flex-wrap items-center gap-2">
              <label className="w-24 shrink-0 text-[12px] text-slate-400" htmlFor="task-title">
                일 이름
              </label>
              <input
                id="task-title"
                className="field min-w-0 flex-1"
                placeholder="안 적으면 내용 앞부분을 이름으로 써요"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                disabled={submitting}
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <label className="w-24 shrink-0 text-[12px] text-slate-400" htmlFor="preset-select">
                누가 맡을까요
              </label>
              <select
                id="preset-select"
                className="field min-w-0 flex-1"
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

            <label className="flex cursor-pointer items-center gap-2 text-[12px] text-slate-400">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 accent-violet-400"
                checked={urgent}
                onChange={(e) => setUrgent(e.target.checked)}
                disabled={submitting}
              />
              기다리는 일보다 이걸 먼저 해주세요
            </label>
          </div>
        )}

        {error && <p className="text-[13px] text-red-400">{error}</p>}
      </div>

      <div className="flex flex-col divide-y divide-white/[0.04]">
        {tasks.length === 0 && (
          <p className="px-5 py-6 text-center text-[13px] text-slate-500">아직 맡긴 일이 없어요.</p>
        )}
        {tasks.map((task) => (
          <div key={task.id} className="group px-5 py-2.5 text-sm">
            <div className="flex items-center gap-3">
            <span className={`h-2 w-2 shrink-0 rounded-full ${STATUS_DOT[task.status]}`} title={STATUS_LABEL[task.status]} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-slate-200">
                {task.parentTaskId && <span className="mr-1 text-violet-300/70">↳</span>}
                {task.title || task.prompt.slice(0, 60)}
              </div>
              {/* Only the folder name — the full path is noise in a list, and
                  it's already chosen right above. */}
              <div
                className="truncate text-[12px] text-slate-600"
                title={task.workspacePath}
              >
                📁 {task.workspacePath.split('/').pop()}
              </div>
            </div>
            <span className="shrink-0 text-[12px] text-slate-500">{STATUS_LABEL[task.status]}</span>

            {/* The pipeline only ever opens a PR — landing it on the default
                branch is this one deliberate click. "PR"/"머지"/"브랜치" are
                the words we hide here: 확인하고, 반영한다. */}
            {task.runId && prs[task.runId]?.prNumber && (
              <>
                <a
                  className="shrink-0 text-[12px] text-violet-300 underline hover:text-violet-200"
                  href={prs[task.runId]!.prUrl ?? '#'}
                  target="_blank"
                  rel="noreferrer"
                  title="새 창에서 바뀐 부분을 하나하나 볼 수 있어요"
                >
                  바뀐 내용 보기
                </a>
                <button
                  type="button"
                  className="btn-primary shrink-0 px-3 py-1 text-xs"
                  onClick={() => handleMerge(task.runId!)}
                  disabled={merging === task.runId}
                  title="확인한 변경 내용을 진짜 프로젝트에 합쳐요"
                >
                  {merging === task.runId ? '반영 중…' : '이대로 반영하기'}
                </button>
              </>
            )}

            {/* Finished work can be extended: the result is remembered, so a
                new feature starts with the previous context already attached. */}
            {task.status === 'completed' && (
              <button
                type="button"
                className="btn-ghost shrink-0"
                onClick={() => {
                  setFollowUpFor(followUpFor === task.id ? null : task.id);
                  setFollowUpText('');
                }}
              >
                여기에 더 만들기
              </button>
            )}
            <button
              type="button"
              className="shrink-0 text-[12px] text-slate-600 opacity-0 transition hover:text-slate-300 group-hover:opacity-100"
              onClick={() => handleDelete(task.id)}
              title="이 목록에서만 지워요. 만들어진 파일은 그대로 남아요"
            >
              목록에서 지우기
            </button>
            <button
              type="button"
              className="shrink-0 text-[12px] text-slate-600 opacity-0 transition hover:text-red-400 group-hover:opacity-100"
              onClick={() => setDeleteFor(task.id)}
              title="만들어진 폴더를 통째로 휴지통으로 보내요"
            >
              결과물 삭제
            </button>
            </div>

            {followUpFor === task.id && (
              <div className="mt-2.5 flex flex-wrap items-start gap-2 border-l-2 border-violet-400/30 pl-3">
                <textarea
                  className="field min-h-[52px] flex-1 resize-y text-[13px]"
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
          </div>
        ))}
      </div>

      {deleteFor && (
        <DeleteWorkspaceDialog
          taskId={deleteFor}
          onClose={() => setDeleteFor(null)}
          onDeleted={() => {
            setDeleteFor(null);
            void loadTasks();
          }}
        />
      )}
    </section>
  );
}
