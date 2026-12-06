import type { Task } from '@aiteam/shared';
import type { RunBrief } from '../../api/client';
import { CANCELLABLE, RETRYABLE, URGENT_PRIORITY } from './taskQueueModel';

/** What a row's buttons ask the queue to do. The queue owns the requests and their error line. */
export interface TaskRowHandlers {
  onCancel: (taskId: string) => void;
  onRetry: (taskId: string) => void;
  onAccept: (taskId: string) => void;
  onBump: (taskId: string) => void;
  onMerge: (runId: string) => void;
  onToggleFollowUp: (taskId: string) => void;
  onToggleEdit: (task: Task) => void;
  onDelete: (taskId: string) => void;
  onDeleteWorkspace: (taskId: string) => void;
  onFollowUp: (taskId: string) => void;
  onSaveEdit: (taskId: string) => void;
  onCloseEdit: () => void;
}

/**
 * The buttons under the selected row, from 받아들이기 through 결과물 삭제.
 * Rendered inline in the row's flex line; only the selected row has them.
 * A letter on a button is the key that does the same (see the queue's keyboard).
 */
export function TaskRowActions({
  task,
  runBriefs,
  isLatest,
  cancelPending,
  retrying,
  accepting,
  merging,
  followUpOpen,
  editOpen,
  handlers,
}: {
  task: Task;
  runBriefs: Record<string, RunBrief>;
  /** Newest task in its folder — the only one that can be built on. */
  isLatest: boolean;
  cancelPending: boolean;
  retrying: boolean;
  accepting: boolean;
  /** runId whose "이대로 반영하기" is in flight. */
  merging: string | null;
  followUpOpen: boolean;
  editOpen: boolean;
  handlers: TaskRowHandlers;
}) {
  const brief = task.runId ? runBriefs[task.runId] : undefined;
  return (
    <>
      {/* M46: a 봐주세요 is often a list of [사소] nits on finished
          work. Retrying spends tokens on them; this says "fine". */}
      {task.status === 'needs-review' && (
        <button
          type="button"
          className="term-btn term-btn-primary"
          onClick={() => handlers.onAccept(task.id)}
          disabled={accepting}
          title="팀장의 지적을 확인했고, 이대로 끝난 걸로 할게요"
        >
          <kbd className="kbd">a</kbd>
          {accepting ? '처리하는 중…' : '받아들이기'}
        </button>
      )}

      {/* M13: put a stopped task back in the queue. Resumes where it
          stopped (finished stages are skipped), so this is cheap even
          for a long pipeline that died near the end. */}
      {RETRYABLE.has(task.status) && (
        <button
          type="button"
          className={task.status === 'failed' ? 'term-btn term-btn-primary' : 'term-btn'}
          onClick={() => handlers.onRetry(task.id)}
          disabled={retrying}
          title="멈춘 지점부터 이어서 다시 해요 (이미 끝난 단계는 건너뛰어요)"
        >
          <kbd className="kbd">r</kbd>
          {retrying ? '다시 넣는 중…' : '다시 시도'}
        </button>
      )}

      {/* The pipeline only ever opens a PR — landing it on the default
          branch is this one deliberate click. "PR"/"머지"/"브랜치" are
          the words we hide here: 확인하고, 반영한다. */}
      {brief?.prNumber && (
        <>
          <a
            className="term-btn"
            href={brief.prUrl ?? '#'}
            target="_blank"
            rel="noreferrer"
            title="새 창에서 바뀐 부분을 하나하나 볼 수 있어요"
          >
            바뀐 내용 보기
          </a>
          {/* Once it is landed the button stops being a button (M34).
              It used to reappear on every refresh, because the merge
              was recorded on GitHub and nowhere else — so the queue
              kept asking the owner to do something already done. */}
          {brief.prMergedAt ? (
            <span
              className="shrink-0 text-[13px]"
              style={{ color: 'var(--ok)' }}
              title={`${new Date(brief.prMergedAt).toLocaleString('ko-KR')}에 반영했어요`}
            >
              ✓ 반영됨
            </span>
          ) : (
            <button
              type="button"
              className="term-btn term-btn-primary"
              onClick={() => handlers.onMerge(task.runId!)}
              disabled={merging === task.runId}
              title="확인한 변경 내용을 진짜 프로젝트에 합쳐요"
            >
              {merging === task.runId ? '반영 중…' : '이대로 반영하기'}
            </button>
          )}
        </>
      )}

      {/* Waiting in line behind others — move it to the front. */}
      {task.status === 'pending' && task.priority < URGENT_PRIORITY && (
        <button
          type="button"
          className="term-btn"
          onClick={() => handlers.onBump(task.id)}
          title="기다리는 다른 일보다 먼저 하게 해요"
        >
          먼저 하기
        </button>
      )}

      {/* Finished work can be extended: the result is remembered, so a
          new feature starts with the previous context already attached.
          Only on the newest task of this folder — see
          latestTaskPerWorkspace for why an older one would build on a
          description of files that have since changed. */}
      {task.status === 'completed' && isLatest && (
        <button
          type="button"
          className="term-btn"
          onClick={() => handlers.onToggleFollowUp(task.id)}
          aria-expanded={followUpOpen}
        >
          여기에 더 만들기
        </button>
      )}

      {/* Not started yet, so the wording can still be fixed — a typo
          used to mean deleting the row and retyping the whole thing. */}
      {task.status === 'pending' && (
        <button
          type="button"
          className="term-btn"
          onClick={() => handlers.onToggleEdit(task)}
          aria-expanded={editOpen}
          title="아직 시작 전이라 내용을 고칠 수 있어요"
        >
          내용 고치기
        </button>
      )}

      {/* M12: stop a task that's still going. Immediate for a queued/
          napping one; for a running one it asks the in-flight session
          to interrupt and shows a busy state until the real status
          (from a task-updated/task-completed event) replaces it. */}
      {CANCELLABLE.has(task.status) && (
        <button
          type="button"
          className="term-btn"
          onClick={() => handlers.onCancel(task.id)}
          disabled={cancelPending}
          title={
            task.status === 'running'
              ? '지금 하는 일을 멈춰요'
              : '이 일을 취소해요 (지금까지 만든 파일은 그대로 남아요)'
          }
        >
          {cancelPending ? '멈추는 중…' : task.status === 'running' ? '멈추기' : '취소'}
        </button>
      )}

      {task.status !== 'running' && (
        <button
          type="button"
          className="term-btn term-btn-quiet"
          onClick={() => handlers.onDelete(task.id)}
          title="이 목록에서만 지워요. 만들어진 파일은 그대로 남아요"
        >
          목록에서 지우기
        </button>
      )}
      <button
        type="button"
        className="term-btn term-btn-quiet hover:!text-[color:var(--danger)] focus-visible:!text-[color:var(--danger)]"
        onClick={() => handlers.onDeleteWorkspace(task.id)}
        title="만들어진 폴더를 통째로 휴지통으로 보내요"
      >
        결과물 삭제
      </button>
    </>
  );
}
