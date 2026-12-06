import type { StageRecord, Task } from '@aiteam/shared';
import type { Load } from '../../journey/useLoad';
import { stripCells, type CellTone } from './taskDetailModel';

/** The bar's colour and the word's colour, per state. Rest stays calm; only the live ones speak up. */
const TONE: Record<CellTone, { bar: string; word: string }> = {
  done: { bar: 'var(--ok)', word: 'var(--text-3)' },
  current: { bar: 'var(--accent)', word: 'var(--accent)' },
  turn: { bar: 'var(--warn)', word: 'var(--warn)' },
  danger: { bar: 'var(--danger)', word: 'var(--danger)' },
  rest: { bar: 'var(--surface-3)', word: 'var(--text-3)' },
};

const GAP = 12;
const MIN_CELL = 80;

/**
 * The run at a glance: one short bar per stage, who does it and how it stands,
 * in words ("끝남 54초", "하는 중", "아직") — the colour of the bar is only the
 * second hint. The detailed list (commits, undo) lives in the 진행 tab.
 * Draws nothing until the run has stages; the tab says why.
 */
export function StageStrip({ task, load }: { task: Task; load: Load<StageRecord[]> }) {
  if (!task.runId || load.status === 'error') return null;
  if (load.status === 'loading') return <div className="skeleton h-[52px]" aria-hidden="true" />;
  if (load.data.length === 0) return null;

  const cells = stripCells(task, load.data);
  const n = cells.length;
  // Every stage shares one row while each still gets 80px; only when the pane is
  // too narrow for that do the stages fold onto a second row (never a 4+1 split at desktop width).
  const column = `max(${MIN_CELL}px, calc((100% - ${(n - 1) * GAP + 1}px) / ${n}))`;
  return (
    <ol
      className="grid gap-x-3 gap-y-4"
      style={{ gridTemplateColumns: `repeat(auto-fit, minmax(${column}, 1fr))` }}
      aria-label="단계별 진행 상황"
    >
      {cells.map((c) => (
        <li key={c.key} className="min-w-0" aria-current={c.tone === 'current' ? 'step' : undefined} title={c.job || undefined}>
          <div
            className={`h-[6px] rounded-full ${c.tone === 'current' ? 'animate-pulse' : ''}`}
            style={{ background: TONE[c.tone].bar }}
            aria-hidden="true"
          />
          <p className="mt-2 break-words text-[13px] font-medium" style={{ color: 'var(--text-1)' }}>
            {c.label}
          </p>
          <p className="nums break-words text-[13px]" style={{ color: TONE[c.tone].word }}>
            {c.state}
          </p>
        </li>
      ))}
    </ol>
  );
}
