import { useLayoutEffect, useRef, useState } from 'react';
import { useRunStore } from '../store/runStore';
import { AskBar, AskMessage } from './AskBar';

/**
 * 비서 — the assistant's half of the right-hand column (M58).
 *
 * Header with its state, the thread (owner on the right, assistant on the
 * left), and the box pinned underneath. It used to be a "console" behind a tab
 * of the team chat; now that the team's own record lives in each task's detail,
 * the assistant is the only conversation in this column, so it is plain chat.
 */

/** Within this many pixels of the bottom counts as "reading the newest message". */
const PINNED_SLACK = 24;

/** Put in the box, not sent — asking something costs a model call, so the owner decides. */
const SUGGESTIONS = ['오늘 뭐가 끝났어?', '멈춘 작업 다시 시도해 줘', '내일 아침 9시에 의존성 점검 예약해 줘'];

export function AssistantPanel() {
  const askLog = useRunStore((s) => s.askLog);
  const asking = useRunStore((s) => s.asking);
  const setAskDraft = useRunStore((s) => s.setAskDraft);

  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const loggedRef = useRef(askLog.length);
  /** Something arrived while the owner was reading further up. */
  const [behind, setBehind] = useState(false);

  // Follow the newest message — but not away from someone who scrolled up to
  // read an older one. Layout effect so the jump happens before paint. The
  // owner's own message always jumps down: they just spoke, they want the answer.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const added = askLog.slice(loggedRef.current);
    loggedRef.current = askLog.length;
    // The first-use text starts at its top; there is no "newest message" yet.
    if (!el || askLog.length === 0) return;
    if (added.some((e) => e.role === 'you')) pinnedRef.current = true;
    if (pinnedRef.current) {
      el.scrollTop = el.scrollHeight;
      setBehind(false);
    } else {
      setBehind(true);
    }
  }, [askLog]);

  function onScroll() {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= PINNED_SLACK;
    if (pinnedRef.current) setBehind(false);
  }

  function jumpToEnd() {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    pinnedRef.current = true;
    setBehind(false);
  }

  return (
    <section aria-labelledby="side-assistant-title" className="flex min-h-[280px] min-w-0 flex-1 flex-col">
      <div className="flex items-center gap-2 px-4 pb-2 pt-3">
        <h2 id="side-assistant-title" className="text-[14px] font-semibold" style={{ color: 'var(--text-1)' }}>
          비서
        </h2>
        <span
          aria-hidden="true"
          className={`h-2 w-2 shrink-0 rounded-full ${asking ? 'animate-pulse' : ''}`}
          style={{ background: 'var(--jarvis)' }}
        />
        <span className="text-[13px]" style={{ color: 'var(--text-3)' }}>
          {asking ? '생각하는 중…' : '준비됨'}
        </span>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col">
        {/* aria-live so a new reply is read out without the owner leaving the box;
            tabIndex so a keyboard can scroll back through the thread. */}
        <div
          ref={scrollRef}
          onScroll={onScroll}
          role="log"
          aria-live="polite"
          aria-label="비서와 나눈 대화"
          tabIndex={0}
          className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-2"
        >
          {askLog.length === 0 ? (
            <div className="flex flex-col gap-3">
              <p className="text-[13px] leading-relaxed" style={{ color: 'var(--text-2)' }}>
                궁금한 걸 물어보거나, 시킬 일을 말해 보세요. 눌러서 확인하기 전에는 아무것도 하지 않아요.
              </p>
              <ul className="flex flex-col gap-2">
                {SUGGESTIONS.map((s) => (
                  <li key={s}>
                    <button
                      type="button"
                      className="min-h-[40px] w-full px-3 py-2 text-left text-[13px] leading-snug transition-colors duration-[180ms] hover:bg-[--surface-3]"
                      style={{
                        borderRadius: 'var(--r-md)',
                        border: '1px solid var(--line-strong)',
                        color: 'var(--text-2)',
                      }}
                      onClick={() => setAskDraft(s)}
                    >
                      {s}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            askLog.map((entry) => <AskMessage key={entry.id} entry={entry} />)
          )}
        </div>

        {behind && (
          <button
            type="button"
            className="btn-ghost absolute bottom-2 right-4 min-h-[36px]"
            style={{ background: 'var(--surface-3)', borderColor: 'var(--accent)', color: 'var(--accent)' }}
            onClick={jumpToEnd}
          >
            ↓ 새 답이 왔어요
          </button>
        )}
      </div>

      <AskBar />
    </section>
  );
}
