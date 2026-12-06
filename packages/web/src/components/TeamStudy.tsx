import { useCallback, useState } from 'react';
import { getStudy, type RoleTrends, type StudyUsage, type TrendNote } from '../api/client';
import { roleKo } from '../agents';
import { compactCount } from '../format';
import { useRunStore } from '../store/runStore';
import { useRefreshOnKey } from '../useRefreshOnKey';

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

export function TeamStudy({ defaultOpen = false, embedded = false }: { defaultOpen?: boolean; embedded?: boolean }) {
  const reloadKey = useRunStore((s) => `${s.studyTick}|${s.resyncTick}`);
  const [trends, setTrends] = useState<RoleTrends[]>([]);
  const [usage, setUsage] = useState<StudyUsage | null>(null);
  const [open, setOpen] = useState(defaultOpen);

  const refresh = useCallback(() => {
    getStudy()
      .then((s) => {
        setTrends(s.trends);
        setUsage(s.usage);
      })
      .catch(() => {
        setTrends([]);
        setUsage(null);
      });
  }, []);

  // Refetch when a study finishes (studyTick) — the only thing that writes
  // these notes — or after a reconnect. The task list used to trigger it too
  // (M60: dropped), and nothing is read while the tab is hidden.
  useRefreshOnKey(reloadKey, refresh);

  if (trends.length === 0) return null;

  const total = trends.reduce((n, t) => n + t.notes.length, 0);
  const cautious = trends.reduce(
    (n, t) => n + t.notes.filter((x) => x.stance !== 'adopt').length,
    0,
  );

  // On its own page (`embedded`) there is nothing to fold away: the page's
  // title and line already say what this is, and the notes are what it is for.
  const isOpen = embedded || open;
  const headContent = (
    <>
      {!embedded && (
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 className="h-title">요즘 흐름 공부</h2>
          <p className="h-sub mt-0">쉴 때 각자 공부한 것 — 걸러서 받아들입니다.</p>
        </div>
      )}
      <span className="flex shrink-0 items-center gap-2">
        {/* What studying has cost so far (M60): it shares the usage window with the work. */}
        {usage && usage.sessions > 0 && (
          <span className="nums text-[13px]" style={{ color: 'var(--text-3)' }} title="지금까지 공부한 횟수와 쓴 토큰">
            {usage.sessions}번 · 토큰 {compactCount(usage.tokens)}
          </span>
        )}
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

      {isOpen && (
        <div className="flex flex-col">
          {trends.map((t, i) => (
            <div
              key={t.role}
              className="px-4 py-3"
              style={i > 0 ? { borderTop: '1px solid var(--line)' } : undefined}
            >
              <div className="flex items-baseline gap-2">
                <h3 className="text-[13.5px] font-semibold" style={{ color: 'var(--text-1)' }}>
                  {roleKo(t.role)}
                </h3>
                <span className="nums text-[13px]" style={{ color: 'var(--text-3)' }}>
                  {dayLabel(t.studiedAt)} 공부함
                </span>
              </div>

              <ul className="mt-2 flex flex-col gap-2">
                {t.notes.map((n, k) => (
                  <li key={k} className="flex items-start gap-2">
                    <span
                      className="chip mt-px shrink-0"
                      style={
                        {
                          '--chip-fg': STANCE[n.stance].fg,
                          '--chip-bg': STANCE[n.stance].bg,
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
                        className="mt-0.5 break-words text-[13px] leading-relaxed"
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
