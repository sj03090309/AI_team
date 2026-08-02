import { useCallback, useEffect, useState } from 'react';
import { getTrends, type RoleTrends, type TrendNote } from '../api/client';
import { roleKo } from '../agents';
import { useRunStore } from '../store/runStore';

/**
 * What the team studied while it had nothing to build.
 *
 * The point isn't the headlines — it's the stance next to each one. The team
 * was asked to keep current WITHOUT chasing fashion, so every note carries a
 * decision (도입 / 보완 / 지양) and the reason behind it. A panel that only
 * listed trends would be exactly the uncritical version the owner didn't want.
 *
 * Collapsed by default, like 팀이 배운 것 — reference material, not something
 * to read on every visit.
 */

const STANCE: Record<TrendNote['stance'], { label: string; fg: string; bg: string }> = {
  adopt: { label: '도입', fg: 'var(--ok)', bg: 'var(--ok-dim)' },
  adapt: { label: '보완', fg: 'var(--warn)', bg: 'var(--warn-dim)' },
  avoid: { label: '지양', fg: 'var(--text-3)', bg: 'var(--surface-2)' },
};

function dayLabel(iso: string): string {
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function TeamStudy() {
  const tasks = useRunStore((s) => s.tasks);
  const studyTick = useRunStore((s) => s.studyTick);
  const [trends, setTrends] = useState<RoleTrends[]>([]);
  const [open, setOpen] = useState(false);

  const refresh = useCallback(() => {
    getTrends()
      .then(setTrends)
      .catch(() => setTrends([]));
  }, []);

  // Refetch when a study finishes (studyTick) and on the same task-list signal
  // the other panels use, so this stays current without its own poll.
  useEffect(refresh, [tasks, studyTick, refresh]);

  if (trends.length === 0) return null;

  const total = trends.reduce((n, t) => n + t.notes.length, 0);
  const cautious = trends.reduce(
    (n, t) => n + t.notes.filter((x) => x.stance !== 'adopt').length,
    0,
  );

  return (
    <section className="panel flex flex-col">
      <button
        type="button"
        className="panel-head w-full text-left"
        style={{ borderBottom: open ? '1px solid var(--line)' : 'none' }}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <div className="min-w-0">
          <h2 className="h-title">요즘 흐름 공부</h2>
          <p className="h-sub">
            맡은 일이 없을 때 각자 자기 분야를 점검한 내용이에요. 그대로 따르지 않고 한 번 걸러서
            판단해 둡니다.
          </p>
        </div>
        <span className="flex shrink-0 items-center gap-2">
          {cautious > 0 && (
            <span
              className="chip nums"
              style={{ '--chip-fg': 'var(--warn)', '--chip-bg': 'var(--warn-dim)' } as React.CSSProperties}
              title="그대로 도입하지 않고 보완하거나 지양하기로 한 항목"
            >
              걸러냄 {cautious}
            </span>
          )}
          <span
            className="chip nums"
            style={{ '--chip-fg': 'var(--accent-hi)', '--chip-bg': 'var(--accent-dim)' } as React.CSSProperties}
          >
            {total}개
          </span>
          <span aria-hidden="true" style={{ color: 'var(--text-3)' }}>
            {open ? '▴' : '▾'}
          </span>
        </span>
      </button>

      {open && (
        <div className="flex flex-col">
          {trends.map((t, i) => (
            <div
              key={t.role}
              className="px-5 py-4"
              style={i > 0 ? { borderTop: '1px solid var(--line)' } : undefined}
            >
              <div className="flex items-baseline gap-2">
                <h3 className="text-[13.5px] font-semibold" style={{ color: 'var(--text-1)' }}>
                  {roleKo(t.role)}
                </h3>
                <span className="nums text-[11.5px]" style={{ color: 'var(--text-4)' }}>
                  {dayLabel(t.studiedAt)} 공부함
                </span>
              </div>

              <ul className="mt-2.5 flex flex-col gap-2.5">
                {t.notes.map((n, k) => (
                  <li key={k} className="flex items-start gap-2">
                    <span
                      className="chip mt-px shrink-0"
                      style={
                        {
                          '--chip-fg': STANCE[n.stance].fg,
                          '--chip-bg': STANCE[n.stance].bg,
                          padding: '1px 8px',
                          fontSize: 11.5,
                        } as React.CSSProperties
                      }
                    >
                      {STANCE[n.stance].label}
                    </span>
                    <div className="min-w-0">
                      <p
                        className="break-words text-[13px] leading-relaxed"
                        style={{ color: 'var(--text-2)' }}
                      >
                        {n.text}
                      </p>
                      {/* The reason is the whole value of a 보완/지양 note — never
                          hidden behind a toggle. */}
                      <p
                        className="mt-0.5 break-words text-[12px] leading-relaxed"
                        style={{ color: 'var(--text-3)' }}
                      >
                        {n.reason}
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
