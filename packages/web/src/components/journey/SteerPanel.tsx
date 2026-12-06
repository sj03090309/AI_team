import { useMemo, useState } from 'react';
import type { SteerNote, StageRecord, Task } from '@aiteam/shared';
import { getSteerNotes, steerRun } from '../../api/client';
import { useJourneyStore } from '../../store/journeyStore';
import { canSteer, clockMinutes, plainError, steerView, upsertNote } from './journeyModel';
import { useLoad, type Load } from './useLoad';

/**
 * "끼어들기": a note from the owner to the team while a task is going. It is
 * handed to the next stage that starts — never pushed into the stage already
 * running — and the list shows which stage actually got it.
 *
 * Hidden for a finished task that never got a note; with notes it stays as a
 * read-only record of what was said.
 */
export function SteerPanel({
  task,
  runId,
  tick,
  stages,
}: {
  task: Task;
  runId: string | null;
  tick: number;
  stages: Load<StageRecord[]>;
}) {
  const [fetched, reload] = useLoad(runId ? () => getSteerNotes(runId) : null, runId ?? '', tick);
  const consumed = useJourneyStore((s) => s.steerConsumed);
  const [sentNotes, setSentNotes] = useState<SteerNote[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const notes = useMemo(
    () => (fetched.status === 'ready' ? fetched.data : []).reduce(upsertNote, sentNotes),
    [fetched, sentNotes],
  );
  const stageList = stages.status === 'ready' ? stages.data : undefined;
  const open = canSteer(task);

  if (!open && notes.length === 0) return null;

  async function send() {
    const body = text.trim();
    if (!runId || !body || busy) return;
    setBusy(true);
    setError(null);
    try {
      const note = await steerRun(runId, body);
      setSentNotes((prev) => upsertNote(prev, note));
      setText('');
    } catch (err) {
      setError(plainError(err instanceof Error ? err.message : null));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel" aria-labelledby="journey-steer-title">
      <div className="panel-head">
        <h3 id="journey-steer-title" className="h-title">
          끼어들기
        </h3>
        {notes.length > 0 && (
          <span className="nums text-[12.5px]" style={{ color: 'var(--text-3)' }}>
            메모 {notes.length}개
          </span>
        )}
      </div>

      <div className="flex flex-col gap-3 px-4 py-3">
        {open && (
          <>
            <p className="text-[13px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
              적어 두면 지금 하는 단계가 끝난 뒤, <b style={{ color: 'var(--text-2)' }}>다음 단계가 시작될 때</b> 팀에게
              전달돼요. 하는 중인 단계에는 바로 들어가지 않아요.
            </p>

            <div>
              <label className="h-label mb-1.5 flex items-center gap-2" htmlFor="journey-steer-input">
                <span aria-hidden="true" className="font-bold" style={{ color: 'var(--accent)' }}>
                  &gt;
                </span>
                끼어들기
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  id="journey-steer-input"
                  type="text"
                  className="field min-w-0 flex-1"
                  placeholder={runId ? '예) 버튼 색은 초록으로 맞춰 주세요' : '작업이 시작되면 쓸 수 있어요'}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    // 한글 조합 중의 Enter는 글자를 확정하는 키라서 보내기로 읽으면 안 돼요.
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                      e.preventDefault();
                      void send();
                    }
                  }}
                  disabled={!runId || busy}
                  autoComplete="off"
                />
                <button
                  type="button"
                  className="btn-primary shrink-0"
                  onClick={() => void send()}
                  disabled={!runId || busy || !text.trim()}
                >
                  {busy ? '보내는 중…' : '보내기'}
                </button>
              </div>
              {!runId && (
                <p className="mt-1.5 text-[12.5px]" style={{ color: 'var(--text-3)' }}>
                  아직 시작 전이라 보낼 곳이 없어요.
                </p>
              )}
              <div aria-live="polite">
                {error && (
                  <p className="mt-2 break-words text-[13px] leading-relaxed" style={{ color: 'var(--danger)' }} role="alert">
                    <span aria-hidden="true" className="mr-2 font-bold">
                      ✕
                    </span>
                    {error}
                  </p>
                )}
              </div>
            </div>
          </>
        )}

        {fetched.status === 'error' && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <p className="text-[13px]" style={{ color: 'var(--danger)' }} role="alert">
              {fetched.message}
            </p>
            <button type="button" className="btn-ghost min-h-[40px]" onClick={reload}>
              다시 불러오기
            </button>
          </div>
        )}

        {notes.length > 0 && (
          <ul className="flex flex-col gap-2.5" aria-label="보낸 메모">
            {notes.map((note) => {
              const view = steerView(note, stageList, consumed[note.id]);
              return (
                <li key={note.id} className="pl-3" style={{ borderLeft: `2px solid ${view.delivered ? 'var(--ok)' : 'var(--line-strong)'}` }}>
                  <p className="whitespace-pre-wrap break-words text-[13.5px] leading-relaxed" style={{ color: 'var(--text-1)' }}>
                    {note.text}
                  </p>
                  <p className="mt-0.5 flex flex-wrap gap-x-2 text-[12.5px]" style={{ color: view.delivered ? 'var(--ok)' : 'var(--text-3)' }}>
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
