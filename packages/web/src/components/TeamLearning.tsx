import { useCallback, useState } from 'react';
import { getLessons, type TeamLesson } from '../api/client';
import { roleKo, withParticle } from '../agents';
import { useRunStore } from '../store/runStore';
import { useRefreshOnKey } from '../useRefreshOnKey';

/**
 * What the team has learned, made visible.
 *
 * The lessons already fed themselves back into later prompts, but nothing on
 * screen ever said so — the owner had no way to tell the thing was getting
 * better, which is the whole reason this exists rather than running Claude
 * Code directly. Repeat count is shown prominently because a lesson learned
 * three times is the team admitting it keeps making the same mistake.
 */

const PREVIEW_COUNT = 4;

export function TeamLearning({ defaultOpen = false, embedded = false }: { defaultOpen?: boolean; embedded?: boolean }) {
  const reloadKey = useRunStore((s) => `${s.finishedTick}|${s.resyncTick}`);
  const [lessons, setLessons] = useState<TeamLesson[]>([]);
  const [showAll, setShowAll] = useState(false);
  /**
   * Collapsed by default. This is reference material — the lessons already do
   * their real job invisibly, by being injected into the agents' prompts. Left
   * open it was the tallest thing on the page, pushing everything actionable
   * off screen to show a list nobody reads top-to-bottom.
   */
  const [open, setOpen] = useState(defaultOpen);

  const refresh = useCallback(() => {
    getLessons()
      .then(setLessons)
      .catch(() => setLessons([]));
  }, []);

  // Re-read when a task finishes — a finished run is the only thing that adds
  // lessons. Before M60 this was any change to the task list (a stage start
  // too); now it is that one event, plus a reconnect, and never while hidden.
  useRefreshOnKey(reloadKey, refresh);

  if (lessons.length === 0) return null;

  const shown = showAll ? lessons : lessons.slice(0, PREVIEW_COUNT);
  const repeated = lessons.filter((l) => l.hits > 1).length;

  // On its own page (`embedded`) there is nothing to fold away: the page's
  // title and line already say what this is, and the list is what it is for.
  const isOpen = embedded || open;
  const headContent = (
    <>
      {!embedded && (
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 className="h-title">팀이 배운 것</h2>
          <p className="h-sub mt-0">스스로 쌓은 교훈 — 다음 작업 때 자동으로 전달돼요.</p>
        </div>
      )}
      <span className="flex shrink-0 items-center gap-2">
        {repeated > 0 && (
          <span
            className="chip nums"
            style={{ '--chip-fg': 'var(--warn)', '--chip-bg': 'var(--warn-dim)' } as React.CSSProperties}
          >
            반복 {repeated}
          </span>
        )}
        <span
          className="chip nums"
          style={{ '--chip-fg': 'var(--accent-hi)', '--chip-bg': 'var(--accent-dim)' } as React.CSSProperties}
        >
          {lessons.length}개
        </span>
        {!embedded && (
          <span aria-hidden="true" style={{ color: 'var(--text-3)' }}>
            {open ? '▴' : '▾'}
          </span>
        )}
      </span>
    </>
  );

  return (
    <section className="panel flex flex-col">
      {embedded ? (
        <div className="panel-head" style={{ borderBottom: '1px solid var(--line)' }}>
          {headContent}
        </div>
      ) : (
        <button
          type="button"
          className="panel-head w-full text-left"
          style={{ borderBottom: open ? '1px solid var(--line)' : 'none' }}
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          {headContent}
        </button>
      )}

      {!isOpen ? null : (
        <>
      {repeated > 0 && (
        <p
          className="mx-4 mt-3 flex items-start gap-2 p-3 text-[13px] leading-relaxed"
          style={{
            borderRadius: 'var(--r-md)',
            background: 'var(--warn-dim)',
            border: '1px solid color-mix(in srgb, var(--warn) 30%, transparent)',
            color: 'var(--text-2)',
          }}
        >
          <span aria-hidden="true" className="font-bold" style={{ color: 'var(--warn)' }}>
            !
          </span>
          <span>
            <strong style={{ color: 'var(--warn)' }}>{repeated}개</strong>는 팀이 두 번 이상 반복해서
            배운 거예요. 계속 놓치고 있다는 뜻이라 더 눈여겨볼 만해요.
          </span>
        </p>
      )}

      <ul className="flex flex-col">
        {shown.map((l, i) => (
          <li
            key={`${l.text.slice(0, 40)}-${i}`}
            className="row"
            style={i > 0 ? { borderTop: '1px solid var(--line)' } : undefined}
          >
            <p className="break-words text-[13.5px] leading-relaxed" style={{ color: 'var(--text-2)' }}>
              {l.text}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
              {/* 이/가 depends on the final consonant — "팀장가" is broken Korean. */}
              <span style={{ color: 'var(--text-3)' }}>
                {withParticle(roleKo(l.source), '이', '가')} 남김
              </span>

              {l.roles.length > 0 && (
                <>
                  <span aria-hidden="true" style={{ color: 'var(--text-4)' }}>
                    ·
                  </span>
                  <span style={{ color: 'var(--accent-hi)' }}>
                    {l.roles.map((r) => roleKo(r)).join(', ')}에게 전달
                  </span>
                </>
              )}

              {l.hits > 1 && (
                <span
                  className="chip nums"
                  style={{ '--chip-fg': 'var(--warn)', '--chip-bg': 'var(--warn-dim)' } as React.CSSProperties}
                >
                  {l.hits}번 반복
                </span>
              )}

              {l.workspacePath && (
                <>
                  <span aria-hidden="true" style={{ color: 'var(--text-4)' }}>
                    ·
                  </span>
                  <span className="truncate" style={{ color: 'var(--text-3)' }} title={l.workspacePath}>
                    {l.workspacePath.split('/').pop()}/
                  </span>
                </>
              )}
            </div>
          </li>
        ))}
      </ul>

      {lessons.length > PREVIEW_COUNT && (
        <button
          type="button"
          className="btn-quiet px-4 py-2.5"
          style={{ borderTop: '1px solid var(--line)', justifyContent: 'center' }}
          onClick={() => setShowAll((v) => !v)}
          aria-expanded={showAll}
        >
          {showAll ? '접기' : `${lessons.length - PREVIEW_COUNT}개 더 보기`}
          <span aria-hidden="true" style={{ opacity: 0.7 }}>
            {showAll ? '▴' : '▾'}
          </span>
        </button>
      )}
        </>
      )}
    </section>
  );
}
