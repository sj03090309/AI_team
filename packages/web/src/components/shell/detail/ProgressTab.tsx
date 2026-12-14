import type { StageRecord, Task } from '@aiteam/shared';
import { getTestGate } from '../../../api/client';
import { clockMinutes, steerView } from '../../journey/journeyModel';
import { ActivityLog } from '../../journey/ActivityLog';
import { StageTimeline } from '../../journey/StageTimeline';
import { useLoad, type Load } from '../../journey/useLoad';
import { testGateView, toneColor, type TestGateRow } from './testGateModel';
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
      <TestGate runId={runId} tick={tick} />
      <SentNotes steer={steer} stages={stages} />
      <ActivityLog runId={runId} task={task} tick={tick} />
    </div>
  );
}

/**
 * M59: the tests the server ran itself — before the team started and after
 * the code was written. Small on purpose: one line per run, the output folded
 * away. Nothing is drawn for a task without any (older, or no code written).
 */
function TestGate({ runId, tick }: { runId: string | null; tick: number }) {
  const [load] = useLoad(runId ? () => getTestGate(runId) : null, runId ?? '', tick);
  const view = load.status === 'ready' ? testGateView(load.data) : null;
  if (!view) return null;

  return (
    <section className="panel" aria-labelledby="detail-tests-title">
      <div className="panel-head">
        <h3 id="detail-tests-title" className="h-title">
          테스트 확인
        </h3>
        <span className="text-[13px]" style={{ color: toneColor(view.tone) }}>
          {view.headline}
        </span>
      </div>

      <div className="flex flex-col gap-3 px-4 py-3">
        <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
          팀원의 말만 믿지 않고 서버가 이 폴더에서 테스트를 직접 돌렸어요.
        </p>
        {view.emptyNote && (
          <p className="text-[13px] leading-relaxed" style={{ color: 'var(--text-2)' }}>
            {view.emptyNote}
          </p>
        )}
        {view.rows.length > 0 && <GateRows rows={view.rows} />}
        {view.typecheck && (
          <>
            <p className="flex flex-wrap items-baseline justify-between gap-x-2 text-[13px]">
              <span className="font-bold" style={{ color: 'var(--text-2)' }}>
                타입 검사
              </span>
              <span style={{ color: toneColor(view.typecheck.tone) }}>{view.typecheck.headline}</span>
            </p>
            <GateRows rows={view.typecheck.rows} />
          </>
        )}
      </div>
    </section>
  );
}

/** One server check's runs, one line each, the output folded away. */
function GateRows({ rows }: { rows: TestGateRow[] }) {
  return (
    <ul className="flex flex-col gap-3">
      {rows.map((row) => (
        <li key={row.id} className="pl-3" style={{ borderLeft: `2px solid ${toneColor(row.tone)}` }}>
          <p className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
            <span style={{ color: 'var(--text-2)' }}>{row.label}</span>
            <span className="font-bold" style={{ color: toneColor(row.tone) }}>
              {row.statusText}
            </span>
            {row.duration && (
              <span className="nums" style={{ color: 'var(--text-3)' }}>
                · {row.duration}
              </span>
            )}
            {row.command && (
              <code className="min-w-0 break-all font-mono text-[12px]" style={{ color: 'var(--text-3)' }}>
                {row.command}
              </code>
            )}
          </p>
          {row.note && (
            <p className="mt-0.5 text-[12.5px] leading-relaxed" style={{ color: 'var(--text-2)' }}>
              {row.note}
            </p>
          )}
          {row.output && (
            <details className="mt-1">
              <summary className="cursor-pointer text-[12.5px]" style={{ color: 'var(--text-3)' }}>
                출력 끝부분 보기
              </summary>
              <pre
                className="mt-1 max-h-[240px] overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-[12px] leading-relaxed"
                style={{ background: 'var(--surface-2)', borderRadius: 'var(--r-sm)', color: 'var(--text-2)' }}
              >
                {row.output}
              </pre>
            </details>
          )}
        </li>
      ))}
    </ul>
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
