import type { StatusFilter } from '../../../store/shellStore';
import { STATUS_FILTERS } from './navModel';

/**
 * 작업 section: which kind of task the list shows. Picking one only filters
 * the list — a page that is open stays open. The count of 내 차례 is the one
 * number that is a badge: it is the only one that asks something of the owner.
 * A zero, or a count not loaded yet, shows nothing.
 */
export function StatusFilters({
  value,
  counts,
  known,
  onChange,
}: {
  value: StatusFilter;
  counts: Record<StatusFilter, number>;
  /** False until the first load answers — nothing shown, never a made-up 0. */
  known: boolean;
  onChange: (filter: StatusFilter) => void;
}) {
  return (
    <section aria-labelledby="nav-tasks">
      <h2 id="nav-tasks" className="sr-only">
        작업
      </h2>
      <ul role="list" className="flex flex-col gap-0.5 max-lg:flex-row max-lg:flex-wrap">
        {STATUS_FILTERS.map((f) => {
          const n = counts[f.key];
          const badge = f.key === 'mine' && known && n > 0;
          return (
            <li key={f.key}>
              <button
                type="button"
                className="term-tab w-full justify-between max-lg:w-auto"
                aria-pressed={value === f.key}
                onClick={() => onChange(f.key)}
              >
                <span className="min-w-0 truncate">{f.label}</span>
                {badge ? (
                  <span
                    className="nums inline-flex min-w-[22px] items-center justify-center rounded-full px-1.5 text-[12px] font-bold leading-[20px]"
                    style={{ background: 'var(--warn)', color: 'var(--bg)' }}
                  >
                    {n}
                    <span className="sr-only">개, 내가 볼 차례예요</span>
                  </span>
                ) : (
                  known &&
                  n > 0 && (
                    <span className="nums text-[13px]" style={{ color: 'var(--text-3)' }}>
                      {n}
                    </span>
                  )
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
