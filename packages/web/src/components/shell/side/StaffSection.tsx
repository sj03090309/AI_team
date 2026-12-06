import { useEffect, useMemo } from 'react';
import { personaFor } from '../../../agents';
import { useRunStore } from '../../../store/runStore';
import { useStaffFeed } from '../../../store/staffFeedStore';
import { useNow } from '../../../useNow';
import { buildStaffView, staleFeedRuns, type StaffCard, type StaffState } from './staffModel';

/** Status words take the colour of what they mean; the words themselves always say it too. */
const STATE_COLOR: Record<StaffState, string> = {
  working: 'var(--accent)',
  waiting: 'var(--warn)',
  done: 'var(--ok)',
};

/**
 * The view for the column, kept current: "N분째" needs a clock (30s is plenty
 * for minutes), and the newest-activity lines of runs that are over are let go
 * so the store does not collect one per run forever.
 */
function useStaffView() {
  const tasks = useRunStore((s) => s.tasks);
  const runBriefs = useRunStore((s) => s.runBriefs);
  const quota = useRunStore((s) => s.quota);
  const questions = useRunStore((s) => s.questions);
  const latestByRun = useStaffFeed((s) => s.latestByRun);
  const now = useNow(30_000);

  useEffect(() => {
    useStaffFeed.getState().forgetMany(staleFeedRuns(tasks, latestByRun, now));
  }, [tasks, latestByRun, now]);

  return useMemo(
    () => buildStaffView({ tasks, runBriefs, latestByRun, quota, now, questions }),
    [tasks, runBriefs, latestByRun, quota, now, questions],
  );
}

function Avatar({ card }: { card: StaffCard }) {
  // The teammate's own colour, kept low: a tint behind a letter in the normal
  // text colour reads on every one of them, which a bright fill would not.
  const tint = personaFor(card.role)?.colors.shirt ?? 'var(--text-4)';
  return (
    <span
      aria-hidden="true"
      className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[14px] font-semibold"
      style={{
        color: 'var(--text-1)',
        background: `color-mix(in srgb, ${tint} 34%, var(--surface-1))`,
        border: `1px solid color-mix(in srgb, ${tint} 55%, transparent)`,
      }}
    >
      {card.initial}
    </span>
  );
}

function Card({ card, onOpenTask }: { card: StaffCard; onOpenTask: (taskId: string) => void }) {
  const working = card.state === 'working';
  return (
    <li
      // The keyboard ring goes round the whole card, which is what the button opens.
      className="panel panel-interactive flex gap-3 px-3 py-3 has-[:focus-visible]:shadow-[0_0_0_2px_var(--accent-hi)]"
      // A subtle ring only for the ones moving right now; the rest keep the plain line.
      style={{ borderRadius: 'var(--r-md)', ...(working ? { borderColor: 'var(--accent-ring)' } : null) }}
    >
      <Avatar card={card} />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-[14px] font-semibold" style={{ color: 'var(--text-1)' }}>
            {card.name}
          </span>
          <span className="nums text-[13px]" style={{ color: STATE_COLOR[card.state] }}>
            {card.status}
          </span>
        </p>
        {/* The whole card opens the task: the button's ::after covers it, so the
            target is the card, not one line of text. */}
        <button
          type="button"
          className="mt-1 block w-full text-left text-[13px] leading-snug outline-none after:absolute after:inset-0 after:rounded-[--r-md]"
          style={{ color: 'var(--text-2)' }}
          aria-label={`${card.title} — 작업 열기`}
          onClick={() => onOpenTask(card.taskId)}
        >
          <span className="line-clamp-2 [overflow-wrap:anywhere]">{card.title}</span>
        </button>
        {card.line && (
          <p
            className="mt-1 line-clamp-2 text-[13px] leading-snug [overflow-wrap:anywhere]"
            style={{ color: 'var(--text-3)' }}
            title={card.line}
          >
            {card.line}
          </p>
        )}
      </div>
    </li>
  );
}

/**
 * 직원 현황 — one card per teammate who is on a task, then who is resting.
 * It sits above the assistant and scrolls on its own; the parent caps its height.
 */
export function StaffSection({
  onOpenTask,
  onOpenOffice,
}: {
  onOpenTask: (taskId: string) => void;
  onOpenOffice: () => void;
}) {
  const view = useStaffView();
  const none = view.cards.length === 0;
  // Before the first load the lists are empty by construction, not by fact, and
  // "다들 쉬는 중" would be a claim nobody checked. A load that failed leaves
  // the usage figures missing along with the tasks — say that instead.
  const hydrated = useRunStore((s) => s.hydrated);
  const loadFailed = useRunStore((s) => s.hydrated && s.quota === null && s.tasks.length === 0);

  return (
    <section
      aria-labelledby="side-staff-title"
      className="flex max-h-[55%] min-h-[96px] shrink flex-col"
      style={{ borderBottom: '1px solid var(--line)' }}
    >
      <div className="flex items-center justify-between gap-2 px-4 pb-1 pt-3">
        <h2 id="side-staff-title" className="text-[14px] font-semibold" style={{ color: 'var(--text-1)' }}>
          직원들이 지금 하는 일
        </h2>
        <button
          type="button"
          className="-mr-2 min-h-[36px] shrink-0 rounded-[--r-sm] px-2 text-[13px] transition-colors duration-[180ms] hover:underline"
          style={{ color: 'var(--accent)' }}
          onClick={onOpenOffice}
        >
          사무실 보기
        </button>
      </div>

      {/* The last 16px fade so a cut-off row reads as "more below"; most of it falls on the padding. */}
      <div
        className="flex min-h-0 flex-col gap-2 overflow-y-auto px-4 pb-3 pt-1"
        style={{ maskImage: 'linear-gradient(to bottom, #000 calc(100% - 16px), transparent)' }}
      >
        {!hydrated ? (
          <div className="flex flex-col gap-2" aria-busy="true" aria-label="직원 현황을 불러오는 중">
            <div className="skeleton h-16" />
            <div className="skeleton h-16" />
          </div>
        ) : loadFailed ? (
          <p className="text-[13px] leading-snug" role="alert" style={{ color: 'var(--danger)' }}>
            팀 상황을 불러오지 못했어요. 서버가 켜져 있는지 확인하고 화면을 새로고침해 주세요.
          </p>
        ) : (
          <>
            {view.sleepNote && (
              <p
                className="px-3 py-2 text-[13px] leading-snug"
                style={{
                  borderRadius: 'var(--r-md)',
                  background: 'var(--warn-surface)',
                  border: '1px solid var(--warn-line)',
                  color: 'var(--warn-text)',
                }}
              >
                {view.sleepNote}
              </p>
            )}

            {none ? (
              <p className="text-[13px]" style={{ color: 'var(--text-2)' }}>
                지금은 다들 쉬는 중이에요
              </p>
            ) : (
              <ul className="flex flex-col gap-2">
                {view.cards.map((card) => (
                  <Card key={card.key} card={card} onOpenTask={onOpenTask} />
                ))}
              </ul>
            )}

            {view.hidden > 0 && (
              <p className="text-[13px]" style={{ color: 'var(--text-3)' }}>
                외 {view.hidden}명
              </p>
            )}

            {view.idle.length > 0 && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
                {!none && (
                  <span className="text-[13px]" style={{ color: 'var(--text-3)' }}>
                    쉬는 중
                  </span>
                )}
                <ul className="flex flex-wrap gap-2" aria-label="쉬고 있는 직원">
                  {view.idle.map((m) => (
                    <li key={m.role} className="chip text-[13px]" style={{ color: 'var(--text-2)' }}>
                      {m.name}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
