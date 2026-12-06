import type { TaskFilter } from './taskQueueModel';

const FILTERS = [
  ['all', '전체'],
  ['active', '진행 중'],
  ['done', '끝난 것'],
  ['stopped', '멈춘 것'],
] as const;

/**
 * Filter bar. Only worth its space once the list is long enough to scroll
 * past — the queue decides when to show it.
 */
export function TaskFilterBar({
  filter,
  setFilter,
  search,
  setSearch,
}: {
  filter: TaskFilter;
  setFilter: (filter: TaskFilter) => void;
  search: string;
  setSearch: (search: string) => void;
}) {
  return (
    <div
      className="flex flex-wrap items-center gap-2 px-4 py-2"
      style={{ borderBottom: '1px solid var(--line)' }}
    >
      {FILTERS.map(([key, label]) => (
        <button
          key={key}
          type="button"
          className="chip"
          style={
            filter === key
              ? ({ '--chip-fg': 'var(--accent-hi)', '--chip-bg': 'var(--accent-dim)' } as React.CSSProperties)
              : undefined
          }
          aria-pressed={filter === key}
          onClick={() => setFilter(key)}
        >
          {label}
        </button>
      ))}
      <input
        id="task-search-input"
        className="field ml-auto max-w-[220px] flex-1 py-1.5 text-[13px]"
        style={{ minWidth: 130 }}
        placeholder="내용·폴더로 찾기"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        aria-label="할 일 검색"
      />
    </div>
  );
}
