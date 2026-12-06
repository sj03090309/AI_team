import { useCallback, useState } from 'react';
import {
  dismissAllBacklog,
  dismissBacklogItem,
  getBacklog,
  queueBacklogItem,
  type BacklogItem,
} from '../api/client';
import { dayLabel } from '../format';
import { useRunStore } from '../store/runStore';
import { useRefreshOnKey } from '../useRefreshOnKey';
import { invalidateMoreCounts } from './term/moreCountsStore';
import { backlogSourceLabel, backlogSubtitle, groupBacklog, SCOUT_SOURCE as SCOUT } from './backlogModel';

/** How many of the assistant's ideas show before "더 보기". */
const SCOUT_PREVIEW = 3;

/**
 * The "come back and improve it later" panel. A finished run leaves its
 * suggestions here (the CEO's direction verdict files them), and one click
 * turns any of them into the next queued task — carrying the original
 * reasoning as the prompt, so nothing has to be retyped or remembered.
 *
 * Two kinds of row, kept apart (M46). The team's own suggestions are about
 * work that exists, with a folder and a one-click 맡기기; the assistant's are
 * ideas for programs that don't exist yet. They used to share one list,
 * newest first — so after a few unattended weeks one real panel held 71 of
 * the assistant's ideas with the single team suggestion at row 69. Now the
 * team's come first, the assistant's fold to three, and they can be cleared
 * in one press.
 *
 * M59: what the idle-time folder health check found broken goes above both —
 * a failing test suite in a folder the owner works in is the most urgent
 * thing on this page, and it closes itself once a later check passes.
 */
export function Backlog({ embedded = false }: { embedded?: boolean }) {
  // M60: only what files or takes a suggestion — not every task-list change.
  const reloadKey = useRunStore((s) => `${s.backlogTick}|${s.queuedTick}|${s.finishedTick}|${s.resyncTick}`);
  const loadTasks = useRunStore((s) => s.loadTasks);
  const setTaskDraft = useRunStore((s) => s.setTaskDraft);
  const [items, setItems] = useState<BacklogItem[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [showAllScout, setShowAllScout] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);

  const refresh = useCallback(() => {
    getBacklog()
      .then(setItems)
      .catch(() => setItems([]));
  }, []);

  // Runs on mount, when a run finishes (it may have filed new items), when a
  // task is queued (it may have been one of these), and on `backlogTick` — the
  // idea scout and the health check file suggestions precisely when nothing
  // in the queue is moving (M26, M59). Before M60 it was every change to the
  // task list, stage starts included. Held while the tab is hidden and caught
  // up once when it is shown (useRefreshOnKey).
  useRefreshOnKey(reloadKey, refresh);

  /** After a change made here: this list and the 더 보기 number. */
  const refreshAll = useCallback(() => {
    refresh();
    invalidateMoreCounts();
  }, [refresh]);

  async function handleQueue(id: string) {
    setBusyId(id);
    setError(null);
    try {
      await queueBacklogItem(id);
      refreshAll();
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
      refreshAll();
    } catch {
      // Non-fatal — the row stays until the next refresh.
    } finally {
      setBusyId(null);
    }
  }

  async function handleClearScout() {
    setClearing(true);
    setError(null);
    try {
      await dismissAllBacklog(SCOUT);
      setConfirmClear(false);
      setShowAllScout(false);
      refreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setClearing(false);
    }
  }

  if (items.length === 0) return null;

  const { health, team, scout } = groupBacklog(items);
  const scoutShown = showAllScout ? scout : scout.slice(0, SCOUT_PREVIEW);

  const renderRow = (item: BacklogItem, first: boolean) => (
    <div key={item.id} className="row" style={first ? undefined : { borderTop: '1px solid var(--line)' }}>
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2.5">
        {/* Width floor so the buttons wrap below on a phone instead of
            squeezing the title and caption into a one-word column. */}
        <div className="min-w-[min(100%,240px)] flex-1">
          <button
            type="button"
            className="block w-full break-words text-left text-[13.5px] font-medium"
            style={{ color: 'var(--text-1)' }}
            onClick={() => setExpanded(expanded === item.id ? null : item.id)}
            aria-expanded={expanded === item.id}
          >
            {item.title}
            <span aria-hidden="true" className="ml-1.5 text-[13px]" style={{ color: 'var(--text-3)' }}>
              {expanded === item.id ? '▴' : '▾'}
            </span>
          </button>
          <div className="mt-1 flex items-center gap-2 text-[13px]" style={{ color: 'var(--text-3)' }}>
            <span className="shrink-0" style={health.includes(item) ? { color: 'var(--warn)' } : undefined}>
              {backlogSourceLabel(item.source)}
            </span>
            <span aria-hidden="true" style={{ color: 'var(--text-4)' }}>
              ·
            </span>
            {/* A scouted idea is a program that doesn't exist yet, so it
                has no folder — saying so is more honest than picking one. */}
            <span className="truncate" title={item.workspacePath ?? undefined}>
              {item.workspacePath ? `${item.workspacePath.split('/').pop()}/` : '폴더 미정'}
            </span>
            <span aria-hidden="true" style={{ color: 'var(--text-4)' }}>
              ·
            </span>
            <span className="shrink-0">{dayLabel(item.createdAt)}</span>
          </div>
          {expanded === item.id && (
            <p
              className="anim-rise mt-2 whitespace-pre-wrap break-words p-3 text-[13px] leading-relaxed"
              style={{
                borderRadius: 'var(--r-sm)',
                border: '1px solid var(--line)',
                background: 'var(--bg)',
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
              item.workspacePath ? handleQueue(item.id) : setTaskDraft(`${item.title}\n\n${item.detail}`)
            }
            disabled={busyId === item.id}
          >
            {busyId === item.id ? '…' : item.workspacePath ? '이거 맡기기' : '어디에 만들지 고르기'}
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
  );

  return (
    <section className="panel flex flex-col">
      <div className="panel-head">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          {!embedded && <h2 className="h-title">이렇게 더 하면 좋겠어요</h2>}
          <p className="h-sub mt-0">
            {backlogSubtitle({ health: health.length, team: team.length, scout: scout.length })}
          </p>
        </div>
        <span
          className="chip nums"
          style={{ '--chip-fg': 'var(--accent-hi)', '--chip-bg': 'var(--accent-dim)' } as React.CSSProperties}
        >
          {items.length}개
        </span>
      </div>

      {health.length > 0 && (
        <>
          <div
            className="px-4 py-2 text-[13px]"
            style={{ background: 'var(--surface-2)', color: 'var(--text-3)' }}
            title="할 일이 없을 때 서버가 폴더의 테스트와 타입 검사를 직접 돌려 봐요. 토큰은 안 쓰고, 다음 검진에서 통과하면 저절로 닫혀요."
          >
            건강검진에서 깨진 걸 찾았어요 <span className="nums">{health.length}</span>개
          </div>
          <div className="flex flex-col">{health.map((item, i) => renderRow(item, i === 0))}</div>
        </>
      )}

      {team.length > 0 && (
        <div className="flex flex-col" style={health.length > 0 ? { borderTop: '1px solid var(--line)' } : undefined}>
          {team.map((item, i) => renderRow(item, i === 0))}
        </div>
      )}

      {scout.length > 0 && (
        <>
          <div
            className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 text-[13px]"
            style={{
              borderTop: team.length + health.length > 0 ? '1px solid var(--line)' : undefined,
              background: 'var(--surface-2)',
              color: 'var(--text-3)',
            }}
          >
            <span className="flex-1">
              비서가 찾아온 아이디어 <span className="nums">{scout.length}</span>개
            </span>
            {confirmClear ? (
              <span className="flex items-center gap-2">
                <span style={{ color: 'var(--text-2)' }}>{scout.length}개를 전부 치울까요?</span>
                <button type="button" className="btn-ghost" onClick={handleClearScout} disabled={clearing}>
                  {clearing ? '치우는 중…' : '네, 치워요'}
                </button>
                <button type="button" className="btn-quiet" onClick={() => setConfirmClear(false)} disabled={clearing}>
                  그만두기
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="btn-quiet"
                onClick={() => setConfirmClear(true)}
                title="비서가 찾아온 아이디어를 모두 '안 할래요'로 넘겨요. 팀 제안은 그대로 남아요."
              >
                전부 안 할래요
              </button>
            )}
          </div>
          <div className="flex flex-col">
            {scoutShown.map((item, i) => renderRow(item, i === 0))}
          </div>
          {scout.length > SCOUT_PREVIEW && (
            <button
              type="button"
              className="btn-quiet mx-4 mb-3 mt-2 self-start"
              onClick={() => setShowAllScout((v) => !v)}
              aria-expanded={showAllScout}
            >
              {showAllScout ? '접기' : `${scout.length - SCOUT_PREVIEW}개 더 보기`}
              <span aria-hidden="true" style={{ opacity: 0.7 }}>
                {showAllScout ? '▴' : '▾'}
              </span>
            </button>
          )}
        </>
      )}

      {error && (
        <p className="break-words px-4 py-3 text-[13px]" style={{ color: 'var(--danger)' }} role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
