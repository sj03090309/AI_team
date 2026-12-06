import { useCallback, useEffect, useState } from 'react';
import type { Schedule } from '@aiteam/shared';
import { deleteSchedule, getSchedules, patchSchedule, runScheduleNow } from '../../api/client';
import { useRunStore } from '../../store/runStore';
import { momentLabel, nextRunLabel, ruleLabel, scheduleName } from './scheduleModel';
import { useScheduleTick } from './scheduleTick';

/**
 * The 예약 list (M56-⑧): every saved "이 시각에 맡겨 줘", when it runs next,
 * and 켜기/끄기 · 지금 한 번 · 지우기. Making one happens in the new-task card
 * (언제 할까요). `embedded`: the page above already carries the title.
 */
export function Schedules({ embedded = false }: { embedded?: boolean }) {
  const tasks = useRunStore((s) => s.tasks);
  const loadTasks = useRunStore((s) => s.loadTasks);
  const tick = useScheduleTick((s) => s.tick);
  const bump = useScheduleTick((s) => s.bump);
  const [items, setItems] = useState<Schedule[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(() => {
    getSchedules()
      .then(setItems)
      .catch(() => setItems((prev) => prev ?? []));
  }, []);

  // A schedule firing makes a task, so the task list moving is the cue to look again.
  useEffect(refresh, [tasks, tick, refresh]);

  async function act(id: string, work: () => Promise<string | null>) {
    setBusyId(id);
    setError(null);
    setNotice(null);
    try {
      const said = await work();
      if (said) setNotice(said);
      bump();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  const toggle = (s: Schedule) =>
    act(s.id, async () => {
      await patchSchedule(s.id, { enabled: !s.enabled });
      return null;
    });
  const runNow = (s: Schedule) =>
    act(s.id, async () => {
      await runScheduleNow(s.id);
      await loadTasks();
      return `“${scheduleName(s, 30)}”을(를) 지금 작업 목록에 넣었어요. 정해진 시각은 그대로예요.`;
    });
  const remove = (s: Schedule) =>
    act(s.id, async () => {
      await deleteSchedule(s.id);
      setConfirmId(null);
      return null;
    });

  if (items == null) return <div className="skeleton h-[120px]" aria-hidden="true" />;

  const on = items.filter((s) => s.enabled).length;
  const now = new Date();

  return (
    <section className="panel flex flex-col">
      <div className="panel-head">
        {!embedded && (
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
            <h2 className="h-title">예약한 일</h2>
            <p className="h-sub mt-0">정해진 시각이 되면 알아서 작업 목록에 넣어요.</p>
          </div>
        )}
        <span
          className="chip nums"
          style={{ '--chip-fg': 'var(--accent-hi)', '--chip-bg': 'var(--accent-dim)' } as React.CSSProperties}
        >
          켜짐 {on}개
        </span>
      </div>

      {items.length === 0 && (
        <p className="px-4 py-6 text-[13px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
          예약한 일이 없어요. 새 작업에서 ‘언제 할까요’를 한 번·매일·매주로 고르면 그 시각에 알아서 맡겨요.
        </p>
      )}

      {items.map((s, i) => {
        const busy = busyId === s.id;
        return (
          <div key={s.id} className="row" style={i === 0 ? undefined : { borderTop: '1px solid var(--line)' }}>
            <div className="flex flex-wrap items-start gap-x-3 gap-y-2.5">
              <div className="min-w-[min(100%,240px)] flex-1">
                <p
                  className="break-words text-[13.5px] font-medium"
                  style={{ color: s.enabled ? 'var(--text-1)' : 'var(--text-3)' }}
                  title={s.prompt}
                >
                  {scheduleName(s)}
                </p>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px]" style={{ color: 'var(--text-3)' }}>
                  <span className="nums shrink-0" style={{ color: s.enabled ? 'var(--accent)' : undefined }}>
                    {ruleLabel(s)}
                  </span>
                  <span aria-hidden="true" style={{ color: 'var(--text-4)' }}>
                    ·
                  </span>
                  <span className="nums shrink-0">{nextRunLabel(s, now)}</span>
                  <span aria-hidden="true" style={{ color: 'var(--text-4)' }}>
                    ·
                  </span>
                  <span className="truncate" title={s.workspacePath}>
                    {s.workspacePath.split('/').pop()}/
                  </span>
                  {s.lastRunAt && (
                    <>
                      <span aria-hidden="true" style={{ color: 'var(--text-4)' }}>
                        ·
                      </span>
                      <span className="nums shrink-0">마지막 {momentLabel(s.lastRunAt, now)}</span>
                    </>
                  )}
                </div>
                {s.lastError && (
                  <p className="mt-1 break-words text-[13px]" style={{ color: 'var(--warn)' }}>
                    지난 차례는 건너뛰었어요: {s.lastError}
                  </p>
                )}
              </div>

              {confirmId === s.id ? (
                <div className="flex shrink-0 flex-wrap items-center gap-2 text-[13px]">
                  <span style={{ color: 'var(--text-2)' }}>이 예약을 지울까요?</span>
                  <button type="button" className="term-btn" onClick={() => void remove(s)} disabled={busy}>
                    {busy ? '지우는 중…' : '네, 지워요'}
                  </button>
                  <button type="button" className="term-btn term-btn-quiet" onClick={() => setConfirmId(null)} disabled={busy}>
                    그만두기
                  </button>
                </div>
              ) : (
                <div className="flex shrink-0 flex-wrap gap-1.5">
                  <button
                    type="button"
                    className={s.enabled ? 'term-btn' : 'term-btn term-btn-primary'}
                    onClick={() => void toggle(s)}
                    disabled={busy}
                    aria-pressed={s.enabled}
                  >
                    {s.enabled ? '끄기' : '켜기'}
                  </button>
                  <button type="button" className="term-btn" onClick={() => void runNow(s)} disabled={busy}>
                    지금 한 번 실행
                  </button>
                  <button type="button" className="term-btn term-btn-quiet" onClick={() => setConfirmId(s.id)} disabled={busy}>
                    삭제
                  </button>
                </div>
              )}
            </div>
          </div>
        );
      })}

      {notice && !error && (
        <p className="break-words px-4 py-3 text-[13px]" style={{ color: 'var(--ok)' }} role="status">
          ✓ {notice}
        </p>
      )}
      {error && (
        <p className="break-words px-4 py-3 text-[13px]" style={{ color: 'var(--danger)' }} role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
