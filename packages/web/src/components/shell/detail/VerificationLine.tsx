import type { CSSProperties } from 'react';
import type { VerificationItemTone, VerificationView } from './verificationModel';

const QUIET_BOX: CSSProperties = {
  borderRadius: 'var(--r-md)',
  border: '1px solid var(--line)',
  background: 'var(--surface-2)',
};
const WARM_BOX: CSSProperties = {
  borderRadius: 'var(--r-md)',
  border: '1px solid var(--warn-line)',
  background: 'var(--warn-surface)',
};

const ITEM_COLOR: Record<VerificationItemTone, string> = {
  ok: 'var(--ok)',
  warn: 'var(--warn)',
  danger: 'var(--danger)',
  muted: 'var(--text-3)',
};

/**
 * M62: one line under the task's name saying how far the result was checked,
 * in sight whichever tab is open. Opening it lists each check. A native
 * details element, so the keyboard and the open state come with it.
 */
export function VerificationLine({ view }: { view: VerificationView }) {
  const warm = view.tone === 'attention';
  const box = warm ? WARM_BOX : QUIET_BOX;
  const accent = view.tone === 'ok' ? 'var(--ok)' : 'var(--warn)';
  const head = (
    <>
      <span aria-hidden="true" className="w-4 shrink-0 text-center font-bold" style={{ color: accent }}>
        {view.glyph}
      </span>
      <span className="min-w-0 flex-1 break-words" style={{ color: warm ? 'var(--warn-text)' : 'var(--text-1)' }}>
        <span className="mr-2 font-semibold" style={{ color: accent }}>
          {view.label}
        </span>
        {view.headline}
      </span>
    </>
  );

  if (view.items.length === 0) {
    return (
      <div className="flex items-start gap-2 px-4 py-3 text-[14px] leading-relaxed" style={box}>
        {head}
      </div>
    );
  }

  return (
    <details className="group" style={box}>
      <summary className="flex min-h-[44px] cursor-pointer list-none items-start gap-2 px-4 py-3 text-[14px] leading-relaxed [&::-webkit-details-marker]:hidden">
        {head}
        <span className="shrink-0 text-[13px]" style={{ color: warm ? 'var(--warn-text)' : 'var(--text-3)' }}>
          <span className="group-open:hidden">자세히</span>
          <span className="hidden group-open:inline">접기</span>
          <span aria-hidden="true" className="ml-1 inline-block transition-transform duration-200 group-open:rotate-180">
            ▾
          </span>
        </span>
      </summary>
      <ul
        aria-label="확인한 것들"
        className="flex flex-col gap-2 px-4 py-3 text-[13px] leading-relaxed"
        style={{ borderTop: `1px solid ${warm ? 'var(--warn-line)' : 'var(--line)'}` }}
      >
        {view.items.map((item, i) => (
          <li key={i} className="flex items-start gap-2">
            <span aria-hidden="true" className="w-4 shrink-0 text-center font-bold" style={{ color: ITEM_COLOR[item.tone] }}>
              {item.glyph}
            </span>
            <span className="min-w-0 break-words" style={{ color: warm ? 'var(--warn-text)' : 'var(--text-2)' }}>
              <span className="sr-only">{item.word}: </span>
              {item.text}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}
