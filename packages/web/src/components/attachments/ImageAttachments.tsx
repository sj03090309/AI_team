import { useId, useRef } from 'react';
import { ACCEPT_ATTR, attachHint, sizeLabel } from './attachModel';
import type { ImageAttachmentsState } from './useImageAttachments';
import { MAX_TASK_IMAGES } from '@aiteam/shared';

/** ⌘ on a Mac, Ctrl elsewhere — the paste hint says which. */
const PASTE_KEY = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

/** A small picture glyph — the "사진" mark used on the button, the list and the detail. */
export function PhotoIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="5.6" cy="6.3" r="1.25" fill="currentColor" />
      <path d="M2.5 12l3.6-3.4 2.4 2.2 2.2-1.9 2.8 3" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * The attach row of a box (M59): a button that opens the file picker, the
 * thumbnails with a 빼기 button each, and one line of what is going on.
 * Pasting and dropping are wired on the box itself (see useImageAttachments).
 */
export function ImageAttachments({
  state,
  disabled = false,
  compact = false,
  minimal = false,
  note = null,
}: {
  state: ImageAttachmentsState;
  disabled?: boolean;
  /** Why the pictures can't go as the box is set now (one task per line). */
  note?: string | null;
  /** The follow-up box: smaller thumbnails, the hint only once there is room for it. */
  compact?: boolean;
  /** The new-task page: the button is just the picture icon, its hint a tooltip. */
  minimal?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const hintId = useId();
  const { images, preparing, message } = state;
  const full = images.length >= MAX_TASK_IMAGES;
  const thumb = compact ? 48 : 64;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {images.length > 0 && (
        <ul className="flex flex-wrap gap-2" aria-label="붙인 사진">
          {images.map((img) => (
            <li key={img.id} className="relative" title={`${img.name} · ${sizeLabel(img.bytes)}`}>
              <img
                src={img.dataUrl}
                alt={img.name}
                width={thumb}
                height={thumb}
                className="block object-cover"
                style={{
                  width: thumb,
                  height: thumb,
                  borderRadius: 'var(--r-sm)',
                  border: '1px solid var(--line-strong)',
                  background: 'var(--surface-3)',
                }}
              />
              <button
                type="button"
                className="absolute -right-1.5 -top-1.5 flex h-6 w-6 items-center justify-center rounded-full text-[13px] leading-none"
                style={{ background: 'var(--surface-1)', border: '1px solid var(--line-strong)', color: 'var(--text-2)' }}
                onClick={() => state.remove(img.id)}
                disabled={disabled}
                aria-label={`사진 빼기: ${img.name}`}
              >
                <span aria-hidden="true">×</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <button
          type="button"
          className={minimal ? 'btn-ghost h-9 w-9 justify-center p-0' : 'btn-ghost'}
          onClick={() => inputRef.current?.click()}
          disabled={disabled || full}
          aria-describedby={hintId}
          aria-label={minimal ? '사진 붙이기' : undefined}
          title={minimal ? `사진 붙이기 · ${attachHint(images.length, PASTE_KEY)}` : undefined}
        >
          <PhotoIcon />
          {!minimal && '사진 붙이기'}
        </button>
        <input
          ref={inputRef}
          type="file"
          accept={ACCEPT_ATTR}
          multiple
          hidden
          tabIndex={-1}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            // Cleared, so picking the same file again after removing it still fires.
            e.target.value = '';
            void state.add(files);
          }}
        />
        <span id={hintId} className={minimal && !preparing ? 'sr-only' : 'text-[13px]'} style={{ color: 'var(--text-3)' }}>
          {preparing ? '사진을 줄이는 중…' : compact && images.length === 0 ? `${PASTE_KEY}+V로 붙여넣어도 돼요` : attachHint(images.length, PASTE_KEY)}
        </span>
      </div>

      <div aria-live="polite" className="empty:hidden">
        {(message ?? note) && (
          <p className="break-words text-[13px] leading-snug" style={{ color: 'var(--warn)' }}>
            {message ?? note}
          </p>
        )}
      </div>
    </div>
  );
}
