import { reasonForDisplay, type Task } from '@aiteam/shared';
import type { RunBrief } from '../../api/client';
import { roleKo } from '../../agents';
import { dayLabel } from '../../format';
import { TaskRowActions, type TaskRowHandlers } from './TaskRowActions';
import { minutesSince, STATUS_LABEL, STATUS_TOKEN, STOPPED, URGENT_PRIORITY } from './taskQueueModel';

/** One-glyph status, TUI style (M54). Always next to the word, never alone. */
const STATUS_GLYPH: Record<Task['status'], string> = {
  pending: '·',
  running: '●',
  paused: '‖',
  completed: '✓',
  'needs-review': '!',
  failed: '✕',
  cancelled: '−',
};

/** One task in the queue: what it is, where it stands, what can be done with it. */
export function TaskRow({
  task,
  index,
  selected,
  onSelect,
  runBriefs,
  now,
  shownRunId,
  blocked,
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
  task: Task;
  index: number;
  /** Under the j/k cursor. */
  selected: boolean;
  /** Puts the cursor on this row — a click anywhere on it. */
  onSelect: () => void;
  runBriefs: Record<string, RunBrief>;
  now: number;
  shownRunId: string | null;
  /** Held back because something earlier in the same folder failed (M17). */
  blocked: boolean;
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
  return (
    <div
      id={`task-row-${task.id}`}
      className={`group row${selected ? ' row-selected' : ''}`}
      style={index > 0 ? { borderTop: '1px solid var(--line)' } : undefined}
      onClick={onSelect}
      aria-current={selected ? 'true' : undefined}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {/* Line number + status glyph: the two columns a TUI list scans by. */}
        <span className="nums flex w-[46px] shrink-0 items-center gap-2 self-start pt-px text-[12px]">
          <span style={{ color: 'var(--text-4)' }}>{String(index + 1).padStart(2, '0')}</span>
          <span
            aria-hidden="true"
            className={task.status === 'running' ? 'animate-pulse' : ''}
            style={{ color: blocked ? 'var(--warn)' : STATUS_TOKEN[task.status].fg, fontWeight: 700 }}
          >
            {blocked ? '‖' : STATUS_GLYPH[task.status]}
          </span>
        </span>
        {/* The floor on the title's width is what makes a busy row wrap
            its buttons onto a second line instead of squeezing the
            title into a two-word column. */}
        <div className="min-w-[min(100%,240px)] flex-1">
          <div className="flex min-w-0 items-center gap-2">
            {task.parentTaskId && (
              <span
                className="shrink-0 text-[13px]"
                style={{ color: 'var(--accent)' }}
                title="이어서 맡긴 일이에요"
              >
                ↳
              </span>
            )}
            {/* Wraps instead of truncating. It was cut at 60 characters
                AND clipped by CSS, so a task queued from a paragraph-long
                prompt showed a fragment ending mid-word with no way to
                read the rest — the row is the only place the request is
                written down. Three lines is enough for any realistic
                prompt while keeping rows scannable; the title attribute
                still holds the whole thing. */}
            <span
              className="line-clamp-3 break-words text-[14px] font-medium leading-snug"
              style={{ color: 'var(--text-1)' }}
              title={task.title || task.prompt}
            >
              {task.title || task.prompt}
            </span>
          </div>
          {/* Only the folder name — the full path is noise in a list, and
              it's already chosen right above. */}
          <div
            className="mt-1 truncate text-[12px]"
            style={{ color: 'var(--text-3)' }}
            title={`${task.workspacePath} · ${new Date(task.updatedAt).toLocaleString('ko-KR')}`}
          >
            <span style={{ color: 'var(--text-2)' }}>{task.workspacePath.split('/').pop()}</span>
            <span style={{ color: 'var(--text-4)' }}> · {dayLabel(task.updatedAt)}</span>
            {task.status === 'pending' && task.priority >= URGENT_PRIORITY && (
              <span style={{ color: 'var(--accent-hi)' }}> · 먼저</span>
            )}
          </div>
          {/* Why a stuck task is stuck, in the agent's own words — see
              runBriefs above. Only ever shown for a task
              that's actually stopped, and only once there's something
              to say (a task that's simply waiting in line has no
              reason yet). */}
          {/* Who is on it and for how long (M50). Several folders can run
              at once and the office follows only one, so a second
              project was a bare "하는 중" with no way to tell progress
              from a hang. updatedAt is when it last turned 'running'. */}
          {task.status === 'running' && (
            <div className="mt-1 text-[12px]" style={{ color: 'var(--accent-hi)' }}>
              ▶ {task.runId && runBriefs[task.runId]?.currentStage
                ? `${roleKo(runBriefs[task.runId]!.currentStage!)} 차례`
                : '시작하는 중'}
              <span style={{ color: 'var(--text-4)' }}>
                {' '}· {minutesSince(now, task.updatedAt)}분째
              </span>
            </div>
          )}
          {task.runId && runBriefs[task.runId]?.lastPauseReason && STOPPED.has(task.status) && (
            <div
              className="mt-1 flex items-start gap-1 text-[12px] leading-snug"
              style={{ color: 'var(--warn)' }}
              title={runBriefs[task.runId]?.lastPauseReason ?? undefined}
            >
              <span aria-hidden="true" className="shrink-0 font-bold">
                !
              </span>
              <span className="line-clamp-2">{reasonForDisplay(runBriefs[task.runId]?.lastPauseReason)}</span>
            </div>
          )}
        </div>

        {/* M17: this one isn't waiting its turn — the scheduler is
            holding it back because something earlier in the same folder
            failed. Without saying so, a held task is indistinguishable
            from a queued one and the owner waits all night for work that
            is never going to start. */}
        {blocked && (
          <span
            className="chip shrink-0"
            style={
              { '--chip-fg': 'var(--warn)', '--chip-bg': 'var(--warn-dim)' } as React.CSSProperties
            }
            title="같은 폴더의 앞선 작업이 실패해서 멈춰 있어요. 그 작업을 다시 시도하거나 목록에서 지우면 이어서 진행돼요."
          >
            ‖ 앞 작업 때문에 대기
          </span>
        )}

        <span
          className="chip"
          style={
            {
              '--chip-fg': STATUS_TOKEN[task.status].fg,
              '--chip-bg': STATUS_TOKEN[task.status].bg,
            } as React.CSSProperties
          }
        >
          {STATUS_LABEL[task.status]}
        </span>

        {/* Claude is the default and stays unlabelled; a Codex task says so. */}
        {task.engine === 'codex' && (
          <span className="chip shrink-0" title="Codex(ChatGPT 구독)가 작업해요">
            Codex
          </span>
        )}

        <TaskRowActions
          task={task}
          runBriefs={runBriefs}
          shownRunId={shownRunId}
          isLatest={isLatest}
          cancelPending={cancelPending}
          retrying={retrying}
          accepting={accepting}
          merging={merging}
          followUpOpen={followUpOpen}
          editOpen={editOpen}
          handlers={handlers}
        />
      </div>

      {followUpOpen && task.status === 'completed' && isLatest && (
        <div
          className="anim-rise mt-3 flex flex-wrap items-start gap-2.5 pl-3.5"
          style={{ borderLeft: '2px solid var(--accent-dim)' }}
        >
          <textarea
            className="field min-h-[60px] min-w-[200px] flex-1 resize-y"
            placeholder="여기에 뭘 더 넣을까요? 앞에서 만든 내용은 팀이 이미 알고 있어요."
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
          className="anim-rise mt-3 flex flex-wrap items-start gap-2.5 pl-3.5"
          style={{ borderLeft: '2px solid var(--warn-dim)' }}
        >
          <textarea
            className="field min-h-[60px] min-w-[200px] flex-1 resize-y"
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
  );
}
