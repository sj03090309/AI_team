import type { Artifact, Task } from '@aiteam/shared';
import { CodeReviewFiles } from '../../journey/CodeReview';
import type { ReviewFile } from '../../journey/reviewModel';
import type { Load } from '../../journey/useLoad';

/**
 * 바뀐 코드: every file the run changed, line by line, with the comment box
 * and "코멘트대로 다시 시키기" — that flow stays here, in the tab it belongs to.
 * Says so plainly while there is nothing to show yet.
 */
export function CodeTab({
  task,
  artifacts,
  reload,
  files,
}: {
  task: Task;
  artifacts: Load<Artifact[]>;
  reload: () => void;
  files: ReviewFile[];
}) {
  if (files.length > 0) return <CodeReviewFiles task={task} files={files} />;

  return (
    <section className="panel px-4 py-5" aria-labelledby="detail-code-title">
      <h3 id="detail-code-title" className="sr-only">
        바뀐 코드
      </h3>
      {!task.runId ? (
        <p className="text-[14px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
          아직 시작하지 않은 작업이에요. 팀이 파일을 고치기 시작하면 바뀐 줄이 여기에 보여요.
        </p>
      ) : artifacts.status === 'loading' ? (
        <div className="space-y-2" aria-busy="true" aria-label="바뀐 코드를 불러오는 중">
          <div className="skeleton h-5 w-1/2" />
          <div className="skeleton h-5" />
          <div className="skeleton h-5 w-5/6" />
        </div>
      ) : artifacts.status === 'error' ? (
        <div>
          <p className="text-[14px] leading-relaxed" style={{ color: 'var(--danger)' }} role="alert">
            {artifacts.message}
          </p>
          <button type="button" className="btn-ghost mt-2 min-h-[40px]" onClick={reload}>
            다시 불러오기
          </button>
        </div>
      ) : (
        <p className="text-[14px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
          아직 바뀐 코드가 없어요. 팀이 파일을 고치면 바뀐 줄이 여기에 보여요.
        </p>
      )}
    </section>
  );
}
