import { useCallback, useEffect, useState } from 'react';
import {
  dismissBacklogItem,
  getBacklog,
  queueBacklogItem,
  type BacklogItem,
} from '../api/client';
import { roleKo } from '../agents';
import { useRunStore } from '../store/runStore';


/**
 * The "come back and improve it later" panel. A finished run leaves its
 * suggestions here (the CEO's direction verdict files them), and one click
 * turns any of them into the next queued task — carrying the original
 * reasoning as the prompt, so nothing has to be retyped or remembered.
 */
export function Backlog() {
  const tasks = useRunStore((s) => s.tasks);
  const loadTasks = useRunStore((s) => s.loadTasks);
  const [items, setItems] = useState<BacklogItem[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  const refresh = useCallback(() => {
    getBacklog()
      .then(setItems)
      .catch(() => setItems([]));
  }, []);

  // Runs on mount and whenever the task list changes — a run that just
  // finished may have filed new items, and reacting to the list we already
  // have avoids adding another socket message type. (This used to be two
  // separate effects with the same callback, which fetched twice on mount.)
  useEffect(refresh, [tasks, refresh]);

  async function handleQueue(id: string) {
    setBusyId(id);
    setError(null);
    try {
      await queueBacklogItem(id);
      refresh();
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDismiss(id: string) {
    setBusyId(id);
    try {
      await dismissBacklogItem(id);
      refresh();
    } catch {
      // Non-fatal — the row stays until the next refresh.
    } finally {
      setBusyId(null);
    }
  }

  if (items.length === 0) return null;

  return (
    <section className="panel flex flex-col">
      <div className="flex items-center justify-between border-b border-white/[0.06] px-5 py-3">
        <div>
          <h2 className="h-label">이렇게 더 하면 좋겠어요</h2>
          <p className="mt-0.5 text-[12px] text-slate-500">팀이 일하면서 떠올린 제안이에요. 마음에 들면 바로 맡기세요.</p>
        </div>
        <span className="chip" style={{ color: '#c6bdf0' }}>
          {items.length}개
        </span>
      </div>

      <div className="flex flex-col divide-y divide-white/[0.04]">
        {items.map((item) => (
          <div key={item.id} className="px-5 py-3">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  className="block w-full text-left text-sm text-slate-200 hover:text-white"
                  onClick={() => setExpanded(expanded === item.id ? null : item.id)}
                >
                  {item.title}
                </button>
                <div className="mt-0.5 flex items-center gap-2 text-[12px] text-slate-500">
                  <span>{roleKo(item.source)} 제안</span>
                  <span>·</span>
                  <span className="truncate">📁 {item.workspacePath.split('/').pop()}</span>
                </div>
                {expanded === item.id && (
                  <p className="mt-2 whitespace-pre-wrap text-[12px] leading-relaxed text-slate-400">
                    {item.detail}
                  </p>
                )}
              </div>

              <div className="flex shrink-0 gap-1.5">
                <button
                  type="button"
                  className="btn-primary px-3 py-1 text-xs"
                  onClick={() => handleQueue(item.id)}
                  disabled={busyId === item.id}
                >
                  {busyId === item.id ? '…' : '이거 맡기기'}
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => handleDismiss(item.id)}
                  disabled={busyId === item.id}
                >
                  안 할래요
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>

      {error && <p className="px-5 pb-3 text-xs text-red-400">{error}</p>}
    </section>
  );
}
