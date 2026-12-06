import './taskList.css';
import type { Task } from '@aiteam/shared';
import { photoMark } from '../../attachments/attachModel';
import { PhotoIcon } from '../../attachments/ImageAttachments';
import { ageLabel, timeText, type QueueRow, type StageProgress } from '../../taskQueue/queueGroups';
import { doneWord, mineReason, runLine, stageSegments, taskTitle, waitInfo } from './rowText';

const TONE_COLOR = { ok: 'var(--ok)', danger: 'var(--danger)', muted: 'var(--text-3)', warn: 'var(--warn)' } as const;

interface RowProps {
  row: QueueRow;
  /** The task open in the detail. */
  selected: boolean;
  /** The folder as the owner calls it (last name; parent too only where two share one). */
  folderLabel: string;
  now: number;
  onOpen: (taskId: string) => void;
}

/**
 * Every row is one real button: Tab reaches it, Enter and Space open it. The
 * id and data attribute are how the list scrolls to it and how the keyboard
 * finds the card that has focus.
 */
function rowAttrs(row: QueueRow, selected: boolean, onOpen: (id: string) => void) {
  return {
    type: 'button' as const,
    id: `task-card-${row.task.id}`,
    'data-task-id': row.task.id,
    'aria-current': selected ? ('true' as const) : undefined,
    onClick: () => onOpen(row.task.id),
  };
}

/** "사진 2장" with a small picture mark, when the owner attached any (M59). */
function Photos({ task }: { task: Task }) {
  const mark = photoMark(task);
  if (!mark) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-[12px]" style={{ color: 'var(--text-3)' }}>
      <PhotoIcon size={12} />
      {mark}
    </span>
  );
}

/** "폴더 · 12분 전 · 사진 2장": the folder gives way to a long name, the time never does. */
function Meta({ path, folder, time, task }: { path: string; folder: string; time: string; task: Task }) {
  return (
    <span className="flex min-w-0 items-baseline gap-1.5 text-[12px]" style={{ color: 'var(--text-3)' }}>
      <span className="min-w-0 truncate" title={path}>
        {folder}
      </span>
      {time && (
        <>
          <span aria-hidden="true">·</span>
          <span className="nums shrink-0">{time}</span>
        </>
      )}
      {photoMark(task) && (
        <>
          <span aria-hidden="true">·</span>
          <Photos task={task} />
        </>
      )}
    </span>
  );
}

function Title({ row }: { row: QueueRow }) {
  return (
    <span className="line-clamp-2 break-words text-[14px] font-medium leading-snug" style={{ color: 'var(--text-1)' }}>
      {taskTitle(row.task)}
    </span>
  );
}

/** 내 차례: the title, what the owner has to do (in the warm colour, in words), where and when. */
export function MineCard({ row, selected, folderLabel, now, onOpen }: RowProps) {
  return (
    <button {...rowAttrs(row, selected, onOpen)} className="task-card">
      <Title row={row} />
      <span className="break-words text-[13px] font-semibold leading-snug" style={{ color: 'var(--warn)' }}>
        {mineReason(row.kind)}
      </span>
      <Meta path={row.task.workspacePath} folder={folderLabel} time={ageLabel(row.task.updatedAt, now)} task={row.task} />
    </button>
  );
}

/** 일하는 중: the title, a bar with one cell per stage, who is doing what, how long. */
export function RunCard({
  row,
  selected,
  folderLabel,
  now,
  onOpen,
  stage,
  progress,
}: RowProps & { stage: string | null; progress: StageProgress | null }) {
  return (
    <button {...rowAttrs(row, selected, onOpen)} className="task-card">
      <Title row={row} />
      {/* The words below carry the same news; the bar is only the picture of it. */}
      <span className="stage-bar" aria-hidden="true">
        {stageSegments(progress).map((state, i) => (
          <span key={i} className={`stage-seg ${state === 'current' ? 'animate-pulse' : ''}`} data-state={state} />
        ))}
      </span>
      <span className="nums break-words text-[13px] leading-snug" style={{ color: 'var(--text-2)' }}>
        {runLine(stage, progress)}
      </span>
      <Meta path={row.task.workspacePath} folder={folderLabel} time={timeText(row, now)} task={row.task} />
    </button>
  );
}

/** 기다리는 중: one line — the title, and on the right where it will run. */
export function WaitLine({
  row,
  selected,
  folderLabel,
  onOpen,
}: Omit<RowProps, 'now'>) {
  const info = waitInfo(row, folderLabel);
  const title = taskTitle(row.task);
  return (
    <button {...rowAttrs(row, selected, onOpen)} className="task-line">
      <span className="flex min-w-0 items-center gap-3">
        <span className="min-w-0 flex-1 truncate text-[13.5px]" style={{ color: 'var(--text-1)' }} title={title}>
          {title}
        </span>
        <Photos task={row.task} />
        {info.side && (
          <span className="max-w-[45%] shrink-0 truncate text-[12px]" style={{ color: 'var(--text-3)' }} title={row.task.workspacePath}>
            {info.side}
          </span>
        )}
      </span>
      {info.sub && (
        <span className="break-words text-[13px] leading-snug" style={{ color: TONE_COLOR[info.sub.tone] }}>
          {info.sub.text}
        </span>
      )}
    </button>
  );
}

/** 끝난 일: one line — the title, how it ended and when. */
export function DoneLine({ row, selected, now, onOpen }: Omit<RowProps, 'folderLabel'>) {
  const { word, tone } = doneWord(row.kind);
  const title = taskTitle(row.task);
  return (
    <button {...rowAttrs(row, selected, onOpen)} className="task-line">
      <span className="flex min-w-0 items-center gap-3">
        <span className="min-w-0 flex-1 truncate text-[13.5px]" style={{ color: 'var(--text-2)' }} title={title}>
          {title}
        </span>
        <Photos task={row.task} />
        <span className="nums flex shrink-0 items-center gap-1.5 text-[12px]">
          {/* 완료 is the usual ending: a green dot says it. 실패·취소 keep their word. */}
          {tone === 'ok' ? (
            <span aria-hidden="true" title={word} className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: 'var(--ok)' }} />
          ) : (
            <span style={{ color: TONE_COLOR[tone] }}>{word}</span>
          )}
          {tone === 'ok' && <span className="sr-only">{word}</span>}
          <span style={{ color: 'var(--text-3)' }}>{ageLabel(row.task.updatedAt, now)}</span>
        </span>
      </span>
    </button>
  );
}
