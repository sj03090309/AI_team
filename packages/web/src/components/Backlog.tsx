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
  const backlogTick = useRunStore((s) => s.backlogTick);
  const loadTasks = useRunStore((s) => s.loadTasks);
  const setTaskDraft = useRunStore((s) => s.setTaskDraft);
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
  // `backlogTick` covers the case the task list cannot: the idea scout files
  // suggestions precisely when nothing in the queue is moving (M26).
  useEffect(refresh, [tasks, backlogTick, refresh]);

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
      <div className="panel-head">
        <div className="min-w-0">
          <h2 className="h-title">💡 이렇게 더 하면 좋겠어요</h2>
          <p className="h-sub">팀이 일하면서 떠올린 제안이에요. 마음에 들면 바로 맡기세요.</p>
        </div>
        <span
          className="chip nums"
          style={{ '--chip-fg': 'var(--accent-hi)', '--chip-bg': 'var(--accent-dim)' } as React.CSSProperties}
        >
          {items.length}개
        </span>
      </div>

      <div className="flex flex-col">
        {items.map((item, i) => (
          <div key={item.id} className="row" style={i > 0 ? { borderTop: '1px solid var(--line)' } : undefined}>
            <div className="flex flex-wrap items-start gap-x-3 gap-y-2.5">
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  className="block w-full text-left text-[14px] font-medium"
                  style={{ color: 'var(--text-1)' }}
                  onClick={() => setExpanded(expanded === item.id ? null : item.id)}
                  aria-expanded={expanded === item.id}
                >
                  {item.title}
                  <span aria-hidden="true" className="ml-1.5 text-[11px]" style={{ color: 'var(--text-3)' }}>
                    {expanded === item.id ? '▴' : '▾'}
                  </span>
                </button>
                <div className="mt-1 flex items-center gap-2 text-[12px]" style={{ color: 'var(--text-3)' }}>
                  <span>{item.source === 'scout' ? '비서가 찾아온 것' : `${roleKo(item.source)} 제안`}</span>
                  <span aria-hidden="true" style={{ color: 'var(--text-4)' }}>
                    ·
                  </span>
                  {/* A scouted idea is a program that doesn't exist yet, so it
                      has no folder — saying so is more honest than picking one. */}
                  <span className="truncate">
                    {item.workspacePath ? `📁 ${item.workspacePath.split('/').pop()}` : '📁 폴더 미정'}
                  </span>
                </div>
                {expanded === item.id && (
                  <p
                    className="anim-rise mt-2.5 whitespace-pre-wrap break-words p-3 text-[12.5px] leading-relaxed"
                    style={{
                      borderRadius: 'var(--r-sm)',
                      background: 'rgba(0,0,0,0.18)',
                      color: 'var(--text-2)',
                    }}
                  >
                    {item.detail}
                  </p>
                )}
              </div>

              <div className="flex shrink-0 gap-2">
                {/* An item with a folder can be queued outright; a scouted idea
                    cannot, because nobody has said where it should be built.
                    It hands the instruction to the task form instead, where the
                    folder is chosen — the missing answer stays a question. */}
                <button
                  type="button"
                  className="btn-primary px-3 py-1.5 text-[13px]"
                  style={{ minHeight: 34 }}
                  onClick={() =>
                    item.workspacePath
                      ? handleQueue(item.id)
                      : setTaskDraft(`${item.title}\n\n${item.detail}`)
                  }
                  disabled={busyId === item.id}
                >
                  {busyId === item.id
                    ? '…'
                    : item.workspacePath
                      ? '이거 맡기기'
                      : '어디에 만들지 고르기'}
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

      {error && (
        <p className="px-5 pb-4 text-[13px]" style={{ color: 'var(--danger)' }} role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
