import { useEffect, useRef } from 'react';
import { useRunStore } from '../store/runStore';
import { AskBar, AskMessage } from './AskBar';
import { AssistantCore, useCoreState } from './AssistantCore';

/**
 * 비서 콘솔 — the assistant's own room (M29).
 *
 * It used to share one scroll with the team's chat, and that was right while
 * the assistant only ever spoke when spoken to: one place to read, one place
 * to ask. It stopped being right once the assistant started talking on its own
 * — a failure at 3am, an idea it went and found — because those lines landed
 * in the middle of a log of stage hand-offs and read as one more agent
 * reporting in. They are not that. They are the program addressing the owner.
 *
 * So the two are now two rooms behind a switch. The team's tab is a *record*:
 * what happened, in order, already done. This is a *console*: the surface is
 * darker and faintly ruled, it states its own status across the top, and the
 * assistant answers in a bracketed rail rather than a chat bubble — because a
 * bubble would make it look like a tenth teammate, which is exactly what it is
 * not.
 */

const STATE_TEXT: Record<string, string> = {
  idle: '대기',
  working: '작업 중',
  attention: '확인 요망',
  sleeping: '휴면',
};

export function AssistantPanel() {
  const askLog = useRunStore((s) => s.askLog);
  const quota = useRunStore((s) => s.quota);
  const coreState = useCoreState();
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [askLog.length]);

  return (
    <>
      {/* The readout. Deliberately flat and technical — this strip is the one
          place the dashboard is allowed to sound like a machine, because it is
          reporting on itself rather than talking to anyone. */}
      <div className="jarvis-readout">
        <span>비서</span>
        <span className="sep">·</span>
        <span className="val">{STATE_TEXT[coreState] ?? coreState}</span>
        {quota && (
          <>
            <span className="sep">·</span>
            <span className="val nums">
              이번 창 {quota.windowTokensUsed.toLocaleString()}
            </span>
          </>
        )}
        <span className="ml-auto flex items-center gap-1.5">
          <AssistantCore size={16} state={coreState} decorative />
        </span>
      </div>

      {askLog.length === 0 ? (
        <div className="jarvis-console flex flex-1 flex-col items-center justify-center px-6 text-center">
          <AssistantCore size={54} state={coreState} decorative />
          <p className="mt-3 text-[13.5px] font-medium" style={{ color: 'var(--text-2)' }}>
            무엇을 도와드릴까요?
          </p>
          <p className="mt-1.5 text-[12.5px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
            지금 상황, 왜 멈췄는지, 다음에 뭘 만들지 —
            <br />
            아래에 물어보시면 기록을 보고 답해드려요.
          </p>
        </div>
      ) : (
        <div
          ref={scrollRef}
          className="jarvis-console flex flex-1 flex-col gap-3 overflow-y-auto px-4 py-4"
        >
          {askLog.map((entry) => (
            <AskMessage key={entry.id} entry={entry} />
          ))}
        </div>
      )}

      <AskBar />
    </>
  );
}
