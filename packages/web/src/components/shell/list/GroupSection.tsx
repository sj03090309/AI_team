import type { ReactNode } from 'react';
import type { GroupKey, QueueRow } from '../../taskQueue/queueGroups';
import type { ListGroup } from './listModel';

/** The label colour of each group: the owner's turn is warm, work in motion is the accent, the rest recedes. */
const GROUP_COLOR: Record<GroupKey, string> = {
  mine: 'var(--warn)',
  run: 'var(--accent)',
  wait: 'var(--text-3)',
  done: 'var(--text-3)',
};

/**
 * One group of the list: a small coloured label (no count — the menu on the
 * left already carries it) and its rows. 끝난 일 is the one that folds: its
 * label and the line under it both open and close the rest.
 */
export function GroupSection({
  group,
  doneOpen,
  onToggleDone,
  action,
  notice,
  renderRow,
}: {
  group: ListGroup;
  doneOpen: boolean;
  onToggleDone: () => void;
  /** A button at the right end of the header (전부 다시 시도). */
  action?: ReactNode;
  /** A line between the header and the rows (what went wrong with that button). */
  notice?: ReactNode;
  renderRow: (row: QueueRow) => ReactNode;
}) {
  const headId = `list-group-${group.key}`;
  const label = group.foldable ? (
    <button
      type="button"
      className="-mx-2 inline-flex min-h-[36px] items-center gap-1.5 px-2"
      style={{ borderRadius: 'var(--r-sm)' }}
      aria-expanded={doneOpen}
      onClick={onToggleDone}
    >
      {group.label}
      <span aria-hidden="true">{doneOpen ? '▴' : '▾'}</span>
    </button>
  ) : (
    group.label
  );
  return (
    <section aria-labelledby={headId} className="flex flex-col gap-2">
      <div className="flex min-h-[36px] items-center justify-between gap-2">
        <h2 id={headId} className="text-[12px] font-bold" style={{ color: GROUP_COLOR[group.key] }}>
          {label}
        </h2>
        {action}
      </div>
      {notice}
      <ul role="list" className={`flex flex-col ${group.key === 'mine' || group.key === 'run' ? 'gap-2' : 'gap-1'}`}>
        {group.shown.map((row) => (
          <li key={row.task.id}>{renderRow(row)}</li>
        ))}
      </ul>
      {group.foldable && (
        <button
          type="button"
          className="term-btn term-btn-quiet self-start"
          aria-expanded={doneOpen}
          onClick={onToggleDone}
        >
          {doneOpen ? '접기' : `지난 일 ${group.hiddenCount}개 더 보기`}
        </button>
      )}
    </section>
  );
}
