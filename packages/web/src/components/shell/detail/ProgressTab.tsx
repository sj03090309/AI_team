import type { StageRecord, Task } from '@aiteam/shared';
import { clockMinutes, steerView } from '../../journey/journeyModel';
import { ActivityLog } from '../../journey/ActivityLog';
import { StageTimeline } from '../../journey/StageTimeline';
import type { Load } from '../../journey/useLoad';
import type { useSteer } from './useSteer';

/**
 * 진행: the stages in detail (who, how long, the commit each left, undo) and
 * the live feed of what the team is touching — plus what the owner said to the
 * team along the way, since that is part of how this run went.
 */
export function ProgressTab({
  task,
  runId,
  tick,
  stages,
  reloadStages,
  steer,
}: {
  task: Task;
  runId: string | null;
  tick: number;
  stages: Load<StageRecord[]>;
  reloadStages: () => void;
  steer: ReturnType<typeof useSteer>;
}) {
  return (
    <div className="flex flex-col gap-6">
      <StageTimeline task={task} runId={runId} load={stages} reload={reloadStages} />
      <SentNotes steer={steer} stages={stages} />
      <ActivityLog runId={runId} task={task} tick={tick} />
    </div>
  );
}

/** The owner's notes to the team, each with where it ended up. Nothing is drawn until there is one. */
function SentNotes({ steer, stages }: { steer: ReturnType<typeof useSteer>; stages: Load<StageRecord[]> }) {
  const stageList = stages.status === 'ready' ? stages.data : undefined;
  if (steer.notes.length === 0 && steer.fetched.status !== 'error') return null;

  return (
    <section className="panel" aria-labelledby="detail-notes-title">
      <div className="panel-head">
        <h3 id="detail-notes-title" className="h-title">
          보낸 한마디
        </h3>
        {steer.notes.length > 0 && (
          <span className="nums text-[13px]" style={{ color: 'var(--text-3)' }}>
            {steer.notes.length}개
          </span>
        )}
      </div>

      <div className="flex flex-col gap-3 px-4 py-3">
        {steer.fetched.status === 'error' && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <p className="text-[13px]" style={{ color: 'var(--danger)' }} role="alert">
              {steer.fetched.message}
            </p>
            <button type="button" className="btn-ghost min-h-[40px]" onClick={steer.reload}>
              다시 불러오기
            </button>
          </div>
        )}
        {steer.notes.length > 0 && (
          <ul className="flex flex-col gap-3">
            {steer.notes.map((note) => {
              const view = steerView(note, stageList, steer.consumed[note.id]);
              return (
                <li
                  key={note.id}
                  className="pl-3"
                  style={{ borderLeft: `2px solid ${view.delivered ? 'var(--ok)' : 'var(--line-strong)'}` }}
                >
                  <p className="whitespace-pre-wrap break-words text-[14px] leading-relaxed" style={{ color: 'var(--text-1)' }}>
                    {note.text}
                  </p>
                  <p
                    className="mt-0.5 flex flex-wrap gap-x-2 text-[13px]"
                    style={{ color: view.delivered ? 'var(--ok)' : 'var(--text-3)' }}
                  >
                    <span aria-hidden="true">{view.delivered ? '✓' : '○'}</span>
                    <span className="min-w-0 break-words">{view.text}</span>
                    <span className="nums" style={{ color: 'var(--text-3)' }}>
                      · {clockMinutes(note.createdAt)}에 보냄
                    </span>
                  </p>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
