import { useState } from 'react';
import type { TaskStatus } from '@aiteam/shared';
import { createTask, removeTask } from '../api/client';
import { useRunStore } from '../store/runStore';

const STATUS_BADGE_STYLES: Record<TaskStatus, string> = {
  pending: 'bg-slate-700 text-slate-300',
  running: 'bg-sky-700 text-sky-100',
  paused: 'bg-amber-700 text-amber-100',
  completed: 'bg-emerald-700 text-emerald-100',
  failed: 'bg-red-700 text-red-100',
};

const STATUS_LABEL: Record<TaskStatus, string> = {
  pending: '대기',
  running: '진행 중',
  paused: '일시정지',
  completed: '완료',
  failed: '실패',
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

  const effectivePreset = preset || presets[0]?.name || '';

  async function handleAdd() {
    if (!prompt.trim()) {
      setError('prompt를 입력하세요.');
      return;
    }
    if (!workspacePath.trim()) {
      setError('workspace 경로를 입력하세요.');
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
      setTitle('');
      setPrompt('');
      setWorkspacePath('');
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
    <section className="flex flex-col gap-3 rounded-lg border border-slate-800 bg-slate-900/60 p-4">
      <h2 className="text-xs font-medium uppercase tracking-wide text-slate-400">작업 큐</h2>

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap gap-2">
          <input
            className="flex-1 rounded-md border border-slate-700 bg-slate-950 px-2 py-1.5 text-sm text-slate-100 placeholder:text-slate-600 focus:border-sky-500 focus:outline-none"
            placeholder="제목 (선택)"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            disabled={submitting}
          />
          <select
            className="rounded-md border border-slate-700 bg-slate-950 px-2 py-1.5 text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
            value={effectivePreset}
            onChange={(e) => setPreset(e.target.value)}
            disabled={submitting}
          >
            {presets.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
              </option>
            ))}
          </select>
          <input
            className="w-20 rounded-md border border-slate-700 bg-slate-950 px-2 py-1.5 text-sm text-slate-100 placeholder:text-slate-600 focus:border-sky-500 focus:outline-none"
            type="number"
            placeholder="우선순위"
            value={priority}
            onChange={(e) => setPriority(e.target.value)}
            disabled={submitting}
          />
        </div>

        <textarea
          className="min-h-[60px] resize-y rounded-md border border-slate-700 bg-slate-950 p-2 text-sm text-slate-100 placeholder:text-slate-600 focus:border-sky-500 focus:outline-none"
          placeholder="prompt — 이 task가 할 일"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          disabled={submitting}
        />

        <div className="flex flex-wrap items-center gap-2">
          <input
            className="flex-1 rounded-md border border-slate-700 bg-slate-950 px-2 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-sky-500 focus:outline-none"
            placeholder="workspace 절대경로 (git 저장소)"
            value={workspacePath}
            onChange={(e) => setWorkspacePath(e.target.value)}
            disabled={submitting}
          />
          <button
            type="button"
            className="rounded-md bg-sky-600 px-4 py-1.5 text-sm font-semibold text-white transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400"
            onClick={handleAdd}
            disabled={submitting}
          >
            {submitting ? '추가 중…' : '큐에 추가'}
          </button>
        </div>

        {error && <p className="text-sm text-red-400">{error}</p>}
      </div>

      <div className="flex flex-col gap-1.5">
        {tasks.length === 0 && (
          <p className="text-sm text-slate-500">큐가 비어 있습니다.</p>
        )}
        {tasks.map((task) => (
          <div
            key={task.id}
            className="flex flex-wrap items-center gap-2 rounded border border-slate-800 bg-slate-950/60 p-2 text-sm"
          >
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${STATUS_BADGE_STYLES[task.status]}`}
            >
              {STATUS_LABEL[task.status]}
            </span>
            <span className="font-medium text-slate-200">{task.title || task.prompt.slice(0, 60)}</span>
            <span className="text-xs text-slate-500">({task.preset})</span>
            <span className="font-mono text-xs text-slate-600">{task.workspacePath}</span>
            <span className="text-xs text-slate-600">우선순위 {task.priority}</span>
            <button
              type="button"
              className="ml-auto rounded border border-red-800 px-2 py-0.5 text-[11px] text-red-300 hover:bg-red-950"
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
