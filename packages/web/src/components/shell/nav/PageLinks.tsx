import { openPage, useShell } from '../../../store/shellStore';
import { useMoreCounts } from '../../term/useMoreCounts';
import { PAGE_LINKS } from './navModel';

/**
 * 더 보기 section: the pages that are not a task. The one that is open says
 * so (aria-current). A number appears only where the count is known — a
 * request that failed shows nothing rather than 0.
 */
export function PageLinks() {
  const page = useShell((s) => s.page);
  const counts = useMoreCounts();

  return (
    <section aria-labelledby="nav-more">
      <h2 id="nav-more" className="px-3 pb-1 text-[12px] font-bold" style={{ color: 'var(--text-3)' }}>
        더 보기
      </h2>
      <ul role="list" className="flex flex-col gap-0.5 max-lg:flex-row max-lg:flex-wrap">
        {PAGE_LINKS.map((p) => {
          const n = p.count ? counts[p.count] : null;
          return (
            <li key={p.key}>
              <button
                type="button"
                className="term-tab w-full justify-between max-lg:w-auto"
                aria-current={page === p.key ? 'page' : undefined}
                onClick={() => openPage(p.key)}
              >
                <span className="min-w-0 truncate">{p.label}</span>
                {n !== null && (
                  <span className="nums text-[13px]" style={{ color: 'var(--text-3)' }}>
                    {n}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
