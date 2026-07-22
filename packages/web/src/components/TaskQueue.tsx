import { useEffect, useState } from 'react';
import type { TaskStatus } from '@aiteam/shared';
import {
  createTask,
  getWorkspaces,
  previewPlan,
  removeTask,
  type PlanPreview,
  type WorkspaceOptions,
} from '../api/client';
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
  pending: '대기',
  running: '진행 중',
  paused: '휴식',
  completed: '완료',
  failed: '실패',
};

/**
 * Human names for pipeline presets. The raw select used to show "feature-dev"
 * with no label at all — it read as a dead button, when it actually decides
 * which team members handle the task.
 */
const PRESET_KO: Record<string, { label: string; flow: string }> = {
  auto: { label: '자동 (권장)', flow: '작업 내용을 보고 팀을 알아서 배정해요' },
  'feature-dev': { label: '기능 개발 (고정)', flow: 'PM → 백엔드 → QA → 테크리드' },
  'frontend-dev': { label: 'UI 개발 (고정)', flow: 'PM → 디자이너 → 프론트엔드 → 테크리드' },
  'build-fix': { label: '빌드/설정 수리 (고정)', flow: 'PM → 데브옵스 → 테크리드' },
};

/** Korean labels for the auto-assigned stage names shown in the preview. */
const STAGE_KO: Record<string, string> = {
  pm: 'PM', designer: '디자이너', backend: '백엔드',
  frontend: '프론트엔드', qa: 'QA', techlead: '테크리드', devops: '데브옵스',
};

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
  const [priority, setPriority] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Folder pick-list: previously used paths + git repos found under home, so
  // an absolute path never has to be hunted down and typed by hand.
  const [workspaces, setWorkspaces] = useState<WorkspaceOptions>({ recent: [], discovered: [] });
  const [manualPath, setManualPath] = useState(false);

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
      setError('prompt를 입력하세요.');
      return;
    }
    if (!workspacePath.trim()) {
      setError('작업 폴더를 선택하세요.');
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
        priority: priority ? Number(priority) : undefined,
      });
      // Keep the folder selected — queueing several tasks against one project
      // is the normal case, and re-picking it every time is the annoyance
      // this picker exists to remove.
      localStorage.setItem(LAST_WORKSPACE_KEY, workspacePath.trim());
      setTitle('');
      setPrompt('');
      setPriority('');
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
        <h2 className="h-label">작업 큐</h2>
      </div>

      <div className="flex flex-col gap-2.5 border-b border-white/[0.06] p-4">
        <div className="flex flex-wrap gap-2">
          <input
            className="field flex-1"
            placeholder="제목 (선택)"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            disabled={submitting}
          />
          <input
            className="field w-24"
            type="number"
            placeholder="우선순위"
            value={priority}
            onChange={(e) => setPriority(e.target.value)}
            disabled={submitting}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="text-[11px] text-slate-500" htmlFor="preset-select">
            작업 종류
          </label>
          <select
            id="preset-select"
            className="field min-w-[150px]"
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
          {effectivePreset === 'auto' ? (
            <span className="text-[11px] text-slate-500">
              {plan
                ? `${plan.stages.map((s) => STAGE_KO[s] ?? s).join(' → ')}`
                : PRESET_KO.auto.flow}
            </span>
          ) : (
            PRESET_KO[effectivePreset] && (
              <span className="text-[11px] text-slate-500">{PRESET_KO[effectivePreset].flow}</span>
            )
          )}
        </div>

        <textarea
          className="field min-h-[64px] resize-y"
          placeholder="이 작업이 할 일을 적어주세요"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          disabled={submitting}
        />

        <div className="flex flex-wrap items-center gap-2">
          <label className="text-[11px] text-slate-500" htmlFor="workspace-select">
            작업 폴더
          </label>

          {manualPath ? (
            <input
              id="workspace-select"
              className="field min-w-0 flex-1 font-mono text-xs"
              placeholder="작업 폴더 절대경로 (git 저장소)"
              value={workspacePath}
              onChange={(e) => setWorkspacePath(e.target.value)}
              disabled={submitting}
              autoFocus
            />
          ) : (
            <select
              id="workspace-select"
              className="field min-w-0 flex-1"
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
              <option value={MANUAL}>직접 입력…</option>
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

          <button type="button" className="btn-primary shrink-0" onClick={handleAdd} disabled={submitting}>
            {submitting ? '추가 중…' : '큐에 추가'}
          </button>
        </div>

        {error && <p className="text-xs text-red-400">{error}</p>}
      </div>

      <div className="flex flex-col divide-y divide-white/[0.04]">
        {tasks.length === 0 && (
          <p className="px-5 py-6 text-center text-xs text-slate-500">큐가 비어 있어요.</p>
        )}
        {tasks.map((task) => (
          <div key={task.id} className="group flex items-center gap-3 px-5 py-2.5 text-sm">
            <span className={`h-2 w-2 shrink-0 rounded-full ${STATUS_DOT[task.status]}`} title={STATUS_LABEL[task.status]} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-slate-200">{task.title || task.prompt.slice(0, 60)}</div>
              <div className="truncate font-mono text-[11px] text-slate-600">{task.workspacePath}</div>
            </div>
            <span className="shrink-0 text-[11px] text-slate-500">{STATUS_LABEL[task.status]}</span>
            <button
              type="button"
              className="shrink-0 text-[11px] text-slate-600 opacity-0 transition hover:text-red-400 group-hover:opacity-100"
              onClick={() => handleDelete(task.id)}
            >
              삭제
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}
