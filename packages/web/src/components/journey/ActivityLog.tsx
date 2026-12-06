import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ActivityEntry, Task } from '@aiteam/shared';
import { getActivity } from '../../api/client';
import { useJourneyStore } from '../../store/journeyStore';
import {
  ACTIVITY_CAP,
  activityLineText,
  activityParts,
  isOngoing,
  kindView,
  LEGEND_KINDS,
  mergeActivity,
} from './journeyModel';
import { useLoad } from './useLoad';

const NO_LIVE: ActivityEntry[] = [];
/** Within this many pixels of the bottom counts as "reading the newest line". */
const PINNED_SLACK = 24;

const Line = memo(function Line({ entry }: { entry: ActivityEntry }) {
  const p = activityParts(entry);
  const kind = kindView(entry.kind);
  return (
    <li className="flex flex-wrap gap-x-3 px-3 py-0.5 leading-snug" title={`${activityLineText(entry)} — ${kind.label}`}>
      <span className="nums shrink-0" style={{ color: 'var(--text-3)' }}>
        {p.time}
      </span>
      <span className="w-[6.5rem] shrink-0 truncate" style={{ color: 'var(--text-2)' }}>
        {p.role}
      </span>
      <span className="w-[3.75rem] shrink-0 font-bold" style={{ color: kind.color }}>
        {p.kind}
      </span>
      <span className="min-w-0 basis-full break-all sm:basis-0 sm:flex-1" style={{ color: 'var(--text-1)' }}>
        {p.target}
      </span>
    </li>
  );
});

/**
 * What the agents are touching, one line each, oldest on top — a terminal's
 * scrollback. The first fetch fills it, the socket appends. It follows the
 * newest line until the reader scrolls up, and then stays put.
 */
export function ActivityLog({ runId, task, tick }: { runId: string | null; task: Task; tick: number }) {
  const [history, reload] = useLoad(runId ? () => getActivity(runId, ACTIVITY_CAP) : null, runId ?? '', tick);
  const live = useJourneyStore((s) => (runId ? s.activityByRun[runId] : undefined)) ?? NO_LIVE;
  const entries = useMemo(
    () => mergeActivity(history.status === 'ready' ? history.data : [], live),
    [history, live],
  );

  const scrollRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  const pinnedRef = useRef(true);
  const [lastSeenId, setLastSeenId] = useState(0);

  const newestId = entries.length ? entries[entries.length - 1].id : 0;

  // Follow the newest line while pinned. Layout effect so the jump happens
  // before paint — no frame of the old scroll position.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [newestId, history.status]);

  function onScroll() {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= PINNED_SLACK;
    if (atBottom === pinnedRef.current) return;
    pinnedRef.current = atBottom;
    setPinned(atBottom);
    if (!atBottom) setLastSeenId(newestId);
  }

  function jumpToEnd() {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    pinnedRef.current = true;
    setPinned(true);
  }

  // A new run starts at the bottom again.
  useEffect(() => {
    pinnedRef.current = true;
    setPinned(true);
  }, [runId]);

  const unseen = pinned ? 0 : entries.filter((e) => e.id > lastSeenId).length;
  const ongoing = task.status === 'running';

  return (
    <section className="panel flex min-w-0 flex-col" aria-labelledby="journey-activity-title">
      <div className="panel-head flex-wrap">
        <h3 id="journey-activity-title" className="h-title flex items-center gap-2">
          실시간 기록
          {ongoing && (
            <span className="flex items-center gap-1 text-[12.5px] font-normal" style={{ color: 'var(--accent)' }}>
              <span aria-hidden="true" className="animate-pulse">
                ●
              </span>
              지금 일하는 중
            </span>
          )}
        </h3>
        {entries.length > 0 && (
          <span className="nums text-[12.5px]" style={{ color: 'var(--text-3)' }}>
            {entries.length >= ACTIVITY_CAP ? `최근 ${ACTIVITY_CAP}줄` : `${entries.length}줄`}
          </span>
        )}
      </div>

      <div className="relative">
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className={`overflow-y-auto overflow-x-hidden py-2 text-[13px] ${entries.length > 0 ? 'h-[320px] sm:h-[400px]' : 'min-h-[96px]'}`}
          style={{ background: 'var(--bg)' }}
          tabIndex={0}
          role="log"
          aria-label="에이전트가 건드린 파일과 명령 기록"
          aria-live="off"
        >
          {!runId ? (
            <p className="px-3 py-2 leading-relaxed" style={{ color: 'var(--text-3)' }}>
              아직 시작하지 않은 작업이에요. 시작하면 팀이 여는 파일과 실행하는 명령이 한 줄씩 여기에 올라와요.
            </p>
          ) : history.status === 'loading' && entries.length === 0 ? (
            <div className="space-y-2 px-3 py-1" aria-busy="true" aria-label="기록을 불러오는 중">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="skeleton h-4" />
              ))}
            </div>
          ) : history.status === 'error' && entries.length === 0 ? (
            <div className="px-3 py-2">
              <p className="leading-relaxed" style={{ color: 'var(--danger)' }} role="alert">
                {history.message}
              </p>
              <button type="button" className="btn-ghost mt-2 min-h-[40px]" onClick={reload}>
                다시 불러오기
              </button>
            </div>
          ) : entries.length === 0 ? (
            <p className="px-3 py-2 leading-relaxed" style={{ color: 'var(--text-3)' }}>
              {isOngoing(task.status) || task.status === 'pending'
                ? '아직 올라온 기록이 없어요. 팀이 파일을 열거나 고치면 한 줄씩 여기에 나타나요.'
                : '남아 있는 기록이 없어요. 이 작업이 실시간 기록 기능이 생기기 전에 돌았을 수 있어요.'}
            </p>
          ) : (
            <ul>
              {entries.map((e) => (
                <Line key={e.id} entry={e} />
              ))}
            </ul>
          )}
        </div>

        {!pinned && (
          <button
            type="button"
            className="btn-ghost absolute bottom-3 right-4 min-h-[40px]"
            style={{ background: 'var(--surface-3)', borderColor: 'var(--accent)', color: 'var(--accent)' }}
            onClick={jumpToEnd}
          >
            ↓ 맨 아래로{unseen > 0 ? ` · 새 기록 ${unseen}줄` : ''}
          </button>
        )}
      </div>

      <p className="flex flex-wrap gap-x-4 gap-y-1 px-4 py-2.5 text-[12.5px]" style={{ borderTop: '1px solid var(--line)', color: 'var(--text-3)' }}>
        {LEGEND_KINDS.map((k) => {
          const v = kindView(k);
          return (
            <span key={k}>
              <b style={{ color: v.color }}>{v.token}</b> {v.label}
            </span>
          );
        })}
      </p>
    </section>
  );
}
