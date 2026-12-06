import { useState } from 'react';
import type { StageRecord, Task } from '@aiteam/shared';
import { rollbackRun } from '../../api/client';
import { jobKo, roleKo } from '../../agents';
import { useRunStore } from '../../store/runStore';
import { plainError, rollbackSummary, shortSha, spanLabel, stageView } from './journeyModel';
import type { Load } from './useLoad';

/**
 * One row per stage the run goes through: who, how it went, when, and the
 * commit it left behind. A stage that left a rollback point offers
 * "이 단계 뒤로 되돌리기", in two steps — the first click only explains what
 * would happen, the second does it.
 */
export function StageTimeline({
  task,
  runId,
  load,
  reload,
}: {
  task: Task;
  runId: string | null;
  load: Load<StageRecord[]>;
  reload: () => void;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const stages = load.status === 'ready' ? load.data : [];
  const doneCount = stages.filter((s) => s.status === 'completed').length;
  // Rewinding files under an agent that is writing them would be a mess.
  const running = task.status === 'running';

  async function rollback(stage: string) {
    if (!runId || busy) return;
    setBusy(stage);
    setNotice(null);
    try {
      const result = await rollbackRun(runId, stage);
      setNotice({ ok: true, text: rollbackSummary(result) });
      setConfirming(null);
      reload();
      void useRunStore.getState().loadTasks();
    } catch (err) {
      setNotice({ ok: false, text: plainError(err instanceof Error ? err.message : null) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="panel" aria-labelledby="journey-stages-title">
      <div className="panel-head">
        <h3 id="journey-stages-title" className="h-title">
          단계
        </h3>
        {stages.length > 0 && (
          <span className="nums text-[12.5px]" style={{ color: 'var(--text-3)' }}>
            {doneCount}/{stages.length} 끝남
          </span>
        )}
      </div>

      {!runId ? (
        <p className="px-4 py-4 text-[13px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
          아직 시작하지 않은 작업이에요. 시작하면 단계가 하나씩 여기에 나타나요.
        </p>
      ) : load.status === 'loading' ? (
        <div className="space-y-2 px-4 py-4" aria-busy="true" aria-label="단계를 불러오는 중">
          {[0, 1, 2].map((i) => (
            <div key={i} className="skeleton h-5" />
          ))}
        </div>
      ) : load.status === 'error' ? (
        <div className="px-4 py-4">
          <p className="text-[13px] leading-relaxed" style={{ color: 'var(--danger)' }} role="alert">
            {load.message}
          </p>
          <button type="button" className="btn-ghost mt-2 min-h-[40px]" onClick={reload}>
            다시 불러오기
          </button>
        </div>
      ) : stages.length === 0 ? (
        <p className="px-4 py-4 text-[13px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
          남아 있는 단계 기록이 없어요. 이 작업이 단계 기록 기능이 생기기 전에 돌았거나, 아직 첫 단계가 시작되지 않았어요.
        </p>
      ) : (
        <ol>
          {stages.map((s, i) => {
            const view = stageView(s.status);
            const plain = s.status === 'pending' || s.status === 'skipped';
            const asking = confirming === s.stage;
            return (
              <li
                key={`${s.stage}-${i}`}
                className="px-4 py-2.5"
                style={i > 0 ? { borderTop: '1px solid var(--line)' } : undefined}
                aria-current={s.status === 'running' ? 'step' : undefined}
              >
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <span
                    aria-hidden="true"
                    className={`w-4 shrink-0 text-center font-bold ${s.status === 'running' ? 'animate-pulse' : ''}`}
                    style={{ color: view.color }}
                  >
                    {view.glyph}
                  </span>
                  <span
                    className="min-w-0 break-words text-[13.5px] font-medium"
                    style={{ color: 'var(--text-1)' }}
                    title={jobKo(s.role) || undefined}
                  >
                    {roleKo(s.role)}
                    {s.stage !== s.role && (
                      <span className="ml-2 text-[12.5px] font-normal" style={{ color: 'var(--text-3)' }}>
                        {s.stage}
                      </span>
                    )}
                  </span>
                  <span className="text-[12.5px]" style={{ color: plain ? 'var(--text-3)' : view.color }}>
                    {view.label}
                  </span>
                  {s.startedAt && (
                    <span className="nums text-[12.5px]" style={{ color: 'var(--text-3)' }}>
                      {spanLabel(s.startedAt, s.endedAt, s.status === 'running')}
                    </span>
                  )}
                  {s.commitSha && (
                    <span
                      className="text-[12.5px]"
                      style={{ color: 'var(--text-3)' }}
                      title={`이 단계가 남긴 저장 기록 ${s.commitSha}`}
                    >
                      저장 {shortSha(s.commitSha)}
                    </span>
                  )}
                  {s.canRollbackTo && !asking && (
                    <button
                      type="button"
                      className="btn-ghost ml-auto min-h-[40px]"
                      onClick={() => {
                        setNotice(null);
                        setConfirming(s.stage);
                      }}
                      disabled={running || busy !== null}
                      title={running ? '일하는 중에는 되돌릴 수 없어요. 끝나거나 멈춘 뒤에 눌러 주세요.' : undefined}
                    >
                      이 단계 뒤로 되돌리기
                    </button>
                  )}
                </div>

                {asking && (
                  <div
                    className="anim-rise mt-2 pl-3"
                    style={{ borderLeft: '2px solid var(--warn)' }}
                    role="group"
                    aria-label={`${roleKo(s.role)} 단계 뒤로 되돌리기 확인`}
                  >
                    <p className="break-words text-[13px] leading-relaxed" style={{ color: 'var(--text-2)' }}>
                      「{roleKo(s.role)}」 단계가 끝난 때로 되돌려요. 그 뒤에 만든 변경은 지우지 않고, 되돌리는 기록을 새로
                      남겨요. 그래서 지난 기록은 그대로 있어요.
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button
                        type="button"
                        className="btn-danger min-h-[40px]"
                        onClick={() => void rollback(s.stage)}
                        disabled={busy !== null}
                      >
                        {busy === s.stage ? '되돌리는 중…' : '네, 되돌릴게요'}
                      </button>
                      <button
                        type="button"
                        className="btn-ghost min-h-[40px]"
                        onClick={() => setConfirming(null)}
                        disabled={busy !== null}
                        autoFocus
                      >
                        그만두기
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}

      <div aria-live="polite">
        {notice && (
          <p
            className="anim-rise break-words px-4 py-3 text-[13px] leading-relaxed"
            style={{
              borderTop: '1px solid var(--line)',
              color: notice.ok ? 'var(--ok)' : 'var(--danger)',
              background: notice.ok ? 'var(--ok-dim)' : 'var(--danger-dim)',
            }}
            role={notice.ok ? 'status' : 'alert'}
          >
            <span aria-hidden="true" className="mr-2 font-bold">
              {notice.ok ? '✓' : '✕'}
            </span>
            {notice.text}
          </p>
        )}
      </div>
    </section>
  );
}
