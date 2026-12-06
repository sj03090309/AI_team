import { useEffect, useRef, useState } from 'react';
import type { SteerNote, StageRecord } from '@aiteam/shared';
import { steerView } from '../../journey/journeyModel';
import type { InputView } from './taskDetailModel';

/** Grows with what is typed, up to about five lines, then scrolls. */
const MAX_HEIGHT = 128;

/**
 * The one input at the bottom of the pane. While the task is going it is a note
 * to the team; once finished it is the follow-up — `view` says which, and
 * `onSend` does it. Enter sends, Shift+Enter makes a new line (and an Enter
 * that only confirms a Korean syllable is not a send). Sticks to the bottom of
 * the scrolling pane, so it is always where the thumb expects it.
 */
export function ReplyBar({
  view,
  onSend,
  busy,
  error,
  lastNote,
  stages,
  consumed,
}: {
  view: InputView;
  /** Resolves true when it went through; the box then clears. */
  onSend: (text: string) => Promise<boolean>;
  busy: boolean;
  error: string | null;
  /** The newest note sent to the team, so the owner sees where it stands. */
  lastNote: SteerNote | undefined;
  stages: StageRecord[] | undefined;
  consumed: Record<number, string>;
}) {
  const [text, setText] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  const ready = view.enabled && !busy && text.trim().length > 0;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
  }, [text]);

  async function send() {
    if (!ready) return;
    if (await onSend(text)) setText('');
  }

  const noteView = view.mode === 'steer' && view.enabled && lastNote ? steerView(lastNote, stages, consumed[lastNote.id]) : null;

  return (
    <div
      className="sticky bottom-0 z-10 px-8 pb-4 pt-3 max-sm:px-4"
      style={{ background: 'var(--surface-1)', borderTop: '1px solid var(--line)' }}
    >
      <div className="w-full max-w-[960px]">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <label className="text-[14px] font-semibold" style={{ color: 'var(--text-1)' }} htmlFor="detail-reply-input">
            {view.label}
          </label>
          {view.enabled && (
            <span className="text-[13px] max-sm:hidden" style={{ color: 'var(--text-3)' }}>
              Enter로 보내고, Shift + Enter로 줄을 바꿔요
            </span>
          )}
        </div>

        <div className="mt-2 flex items-end gap-3">
          <textarea
            id="detail-reply-input"
            ref={ref}
            rows={1}
            className="field min-h-[44px] min-w-0 flex-1 resize-none"
            placeholder={view.placeholder}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              // 한글 조합 중의 Enter는 글자를 확정하는 키라서 보내기로 읽으면 안 돼요.
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              e.preventDefault();
              void send();
            }}
            disabled={!view.enabled || busy}
            aria-describedby="detail-reply-hint"
          />
          <button type="button" className="btn-primary h-[44px] shrink-0" onClick={() => void send()} disabled={!ready}>
            {busy ? view.busyLabel : view.submitLabel}
          </button>
        </div>

        <div id="detail-reply-hint" aria-live="polite" className="mt-2 text-[13px] leading-snug">
          {error ? (
            <p className="break-words" style={{ color: 'var(--danger)' }} role="alert">
              <span aria-hidden="true" className="mr-2 font-bold">
                ✕
              </span>
              {error}
            </p>
          ) : noteView && lastNote ? (
            <p className="flex min-w-0 gap-2" style={{ color: noteView.delivered ? 'var(--ok)' : 'var(--text-3)' }}>
              <span aria-hidden="true">{noteView.delivered ? '✓' : '○'}</span>
              <span className="min-w-0 truncate" title={lastNote.text}>
                “{lastNote.text}” — {noteView.text}
              </span>
            </p>
          ) : view.hint ? (
            <p className="break-words" style={{ color: 'var(--text-3)' }}>
              {view.hint}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
