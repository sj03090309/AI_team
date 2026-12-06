import type { Task } from '@aiteam/shared';
import type { RunBrief } from '../../api/client';
import { timeText, type QueueRow, type Tone } from './queueGroups';
import { TaskRowActions, type TaskRowHandlers } from './TaskRowActions';
import { URGENT_PRIORITY } from './taskQueueModel';

const TONE_COLOR: Record<Tone, string> = {
  warn: 'var(--warn)',
  danger: 'var(--danger)',
  ok: 'var(--ok)',
  accent: 'var(--accent)',
  muted: 'var(--text-3)',
};

/**
 * One task in the list: a single line — glyph, title, folder, state, time —
 * and, only while it is the selected row, the why, the buttons and "열기".
 * Rows that are not selected carry no buttons at all.
 */
export function TaskRow({
  row,
  selected,
  onSelect,
  onOpen,
  runBriefs,
  now,
  isLatest,
  cancelPending,
  retrying,
  accepting,
  merging,
  submitting,
  followUpOpen,
  followUpText,
  setFollowUpText,
  editOpen,
  editText,
  setEditText,
  handlers,
}: {
  row: QueueRow;
  /** Under the j/k cursor — and therefore open. */
  selected: boolean;
  /** A click on the line: opens it, or folds it again. */
  onSelect: () => void;
  /** Opens this task's journey. */
  onOpen: (taskId: string) => void;
  runBriefs: Record<string, RunBrief>;
  now: number;
  isLatest: boolean;
  cancelPending: boolean;
  retrying: boolean;
  accepting: boolean;
  merging: string | null;
  submitting: boolean;
  followUpOpen: boolean;
  followUpText: string;
  setFollowUpText: (text: string) => void;
  editOpen: boolean;
  editText: string;
  setEditText: (text: string) => void;
  handlers: TaskRowHandlers;
}) {
  const task: Task = row.task;
  const title = task.title || task.prompt;
  const folderName = task.workspacePath.split('/').filter(Boolean).pop() ?? task.workspacePath;
  const finished = row.group === 'done';
  const time = timeText(row, now);
  const meta = [
    task.workspacePath,
    task.engine === 'codex' ? 'Codex' : 'Claude Code',
    task.planFirst ? '계획 먼저' : null,
    task.isolated ? '따로 작업 공간' : null,
    task.status === 'pending' && task.priority >= URGENT_PRIORITY ? '먼저 하는 일' : null,
  ].filter(Boolean);

  return (
    <li id={`task-row-${task.id}`} className={selected ? 'row-selected' : undefined}>
      <button
        type="button"
        className="qline"
        aria-expanded={selected}
        aria-current={selected ? 'true' : undefined}
        onClick={onSelect}
        onKeyDown={(e) => {
          // Enter opens the journey, like everywhere else on the page; Space
          // still folds and unfolds the line.
          if (e.key !== 'Enter' || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          onOpen(task.id);
        }}
      >
        <span
          aria-hidden="true"
          className={`font-bold ${row.kind === 'running' ? 'animate-pulse' : ''}`}
          style={{ color: TONE_COLOR[row.tone] }}
        >
          {row.glyph}
        </span>
        <span
          className="qline-cell font-medium"
          style={{ color: finished ? 'var(--text-3)' : 'var(--text-1)' }}
          title={title}
        >
          {task.parentTaskId && (
            <span title="이어서 맡긴 일이에요" style={{ color: 'var(--accent)' }}>
              <span className="sr-only">이어서 맡긴 일: </span>
              <span aria-hidden="true">↳ </span>
            </span>
          )}
          {title}
        </span>
        <span className="qline-cell qline-wide" style={{ color: 'var(--text-3)' }} title={task.workspacePath}>
          {folderName}
        </span>
        <span
          className="qline-cell qline-state nums"
          style={{ color: row.group === 'mine' ? TONE_COLOR[row.tone] : row.group === 'run' ? 'var(--text-2)' : 'var(--text-3)' }}
          title={row.state}
        >
          {row.state}
        </span>
        <span className="qline-cell qline-wide nums text-right" style={{ color: 'var(--text-3)' }}>
          {time || <span aria-hidden="true">—</span>}
        </span>
      </button>

      {selected && (
        <div className="anim-rise flex flex-col gap-3 pb-4 pl-[44px] pr-3 pt-1 max-md:pl-5">
          {row.note && (
            <p
              className="flex min-w-0 items-start gap-2 break-words text-[13px] leading-relaxed"
              style={{ color: TONE_COLOR[row.tone] }}
            >
              <span aria-hidden="true" className="shrink-0 font-bold">
                {row.glyph}
              </span>
              <span className="min-w-0 break-words">{row.note}</span>
            </p>
          )}
          <p className="break-all text-[12px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
            {meta.join(' · ')}
          </p>

          <div className="flex flex-wrap items-center gap-2">
            <TaskRowActions
              task={task}
              runBriefs={runBriefs}
              isLatest={isLatest}
              cancelPending={cancelPending}
              retrying={retrying}
              accepting={accepting}
              merging={merging}
              followUpOpen={followUpOpen}
              editOpen={editOpen}
              handlers={handlers}
            />
            <button
              type="button"
              className={`term-btn ${row.kind === 'plan' ? 'term-btn-primary' : ''}`}
              onClick={() => onOpen(task.id)}
              title="이 일의 전체 과정을 열어요"
            >
              열기
              <kbd className="kbd">⏎</kbd>
            </button>
          </div>

          {followUpOpen && task.status === 'completed' && isLatest && (
            <div
              className="flex flex-wrap items-start gap-2 pl-3"
              style={{ borderLeft: '2px solid var(--accent-dim)' }}
            >
              <textarea
                className="field min-h-[60px] min-w-[200px] flex-1 resize-y"
                placeholder="여기에 뭘 더 넣을까요? 앞에서 만든 내용은 팀이 이미 알고 있어요."
                aria-label="더 만들 내용"
                value={followUpText}
                onChange={(e) => setFollowUpText(e.target.value)}
                disabled={submitting}
                autoFocus
              />
              <button
                type="button"
                className="btn-primary shrink-0"
                onClick={() => handlers.onFollowUp(task.id)}
                disabled={submitting || !followUpText.trim()}
              >
                {submitting ? '맡기는 중…' : '이어서 맡기기'}
              </button>
            </div>
          )}

          {editOpen && (
            <div
              className="flex flex-wrap items-start gap-2 pl-3"
              style={{ borderLeft: '2px solid var(--warn-dim)' }}
            >
              <textarea
                className="field min-h-[60px] min-w-[200px] flex-1 resize-y"
                aria-label="일 내용 고치기"
                value={editText}
                onChange={(e) => setEditText(e.target.value)}
                autoFocus
              />
              <button
                type="button"
                className="btn-primary shrink-0"
                onClick={() => handlers.onSaveEdit(task.id)}
                disabled={!editText.trim() || editText.trim() === task.prompt}
              >
                고치기
              </button>
              <button type="button" className="btn-ghost shrink-0" onClick={handlers.onCloseEdit}>
                그만두기
              </button>
            </div>
          )}
        </div>
      )}
    </li>
  );
}
