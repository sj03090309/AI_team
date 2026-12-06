import { useState } from 'react';

/**
 * "요청 고치기": the wording of a task that has not started yet. A typo used to
 * mean deleting the task and typing everything again. Opens under the header
 * and takes the keyboard; Esc backs out.
 */
export function EditPrompt({
  initial,
  busy,
  onSave,
  onCancel,
}: {
  initial: string;
  busy: boolean;
  onSave: (text: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(initial);
  const unchanged = !text.trim() || text.trim() === initial;

  return (
    <div
      className="anim-rise flex flex-col gap-3 p-4"
      style={{ borderRadius: 'var(--r-md)', border: '1px solid var(--line-strong)', background: 'var(--surface-2)' }}
    >
      <label className="h-label" htmlFor="detail-edit-prompt">
        요청 고치기
      </label>
      <textarea
        id="detail-edit-prompt"
        className="field min-h-[96px] resize-y"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            onCancel();
          }
        }}
        disabled={busy}
        autoFocus
      />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn-primary" onClick={() => onSave(text)} disabled={unchanged || busy}>
          {busy ? '고치는 중…' : '고치기'}
        </button>
        <button type="button" className="btn-ghost min-h-[40px]" onClick={onCancel} disabled={busy}>
          그만두기
        </button>
      </div>
    </div>
  );
}
