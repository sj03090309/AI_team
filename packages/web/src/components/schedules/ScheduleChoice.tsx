import { WEEKDAY_KO, WHEN_OPTIONS, draftHint, type ScheduleDraft } from './scheduleModel';

/**
 * "언제 할까요" in the composer's 옵션 (M56-⑧): 지금 / 한 번 / 매일 / 매주, and
 * the time (and weekday) when it isn't 지금. Anything but 지금 turns 맡기기 into
 * 예약하기 — the server then queues it at that time.
 */
export function ScheduleChoice({
  draft,
  setDraft,
  disabled,
}: {
  draft: ScheduleDraft;
  setDraft: (draft: ScheduleDraft) => void;
  disabled: boolean;
}) {
  const hint = draftHint(draft);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="w-full shrink-0 text-[12.5px] sm:w-28" style={{ color: 'var(--text-3)' }} id="schedule-when-label">
          언제 할까요
        </span>
        <div className="flex flex-wrap items-center gap-1" role="group" aria-labelledby="schedule-when-label">
          {WHEN_OPTIONS.map((o) => (
            <button
              key={o.key}
              type="button"
              className="term-tab"
              aria-pressed={draft.when === o.key}
              onClick={() => setDraft({ ...draft, when: o.key })}
              disabled={disabled}
            >
              {o.label}
            </button>
          ))}
        </div>
        {draft.when === 'weekly' && (
          <select
            className="field w-auto"
            aria-label="요일"
            value={draft.weekday}
            onChange={(e) => setDraft({ ...draft, weekday: Number(e.target.value) })}
            disabled={disabled}
          >
            {WEEKDAY_KO.map((d, i) => (
              <option key={d} value={i}>
                {d}요일
              </option>
            ))}
          </select>
        )}
        {draft.when !== 'now' && (
          <input
            type="time"
            className="field w-auto"
            aria-label="시각"
            value={draft.time}
            onChange={(e) => setDraft({ ...draft, time: e.target.value })}
            disabled={disabled}
            required
          />
        )}
      </div>
      {hint && (
        <p className="text-[12px] leading-relaxed sm:pl-[7.625rem]" style={{ color: 'var(--text-3)' }}>
          {hint} 이 컴퓨터가 켜져 있어야 해요 — 꺼져 있던 사이 놓친 건 켜질 때 한 번만 맡겨요.
        </p>
      )}
    </div>
  );
}
