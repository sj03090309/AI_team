import { useEffect, useRef, useState } from 'react';
import type { TaskAttachment } from '@aiteam/shared';
import { attachmentUrl } from '../../../api/client';
import { attachmentsCaption } from '../../attachments/attachModel';
import { PhotoIcon } from '../../attachments/ImageAttachments';

/**
 * The pictures the owner handed over with this task (M59), under its header:
 * a row of thumbnails, each opening the picture large. Nothing when there are none.
 */
export function TaskAttachments({ taskId, attachments }: { taskId: string; attachments: readonly TaskAttachment[] | undefined }) {
  const [open, setOpen] = useState<TaskAttachment | null>(null);
  if (!attachments || attachments.length === 0) return null;

  return (
    <section aria-labelledby={`attach-${taskId}`} className="flex flex-col gap-2">
      <h2 id={`attach-${taskId}`} className="flex items-center gap-1.5 text-[13px] font-semibold" style={{ color: 'var(--text-2)' }}>
        <PhotoIcon />
        {attachmentsCaption(attachments)}
      </h2>
      <ul className="flex flex-wrap gap-2">
        {attachments.map((a) => {
          const label = `${a.name ?? `사진 ${a.index + 1}`}${a.inheritedFrom ? ' (이전 작업)' : ''}`;
          return (
            <li key={a.index}>
              <button
                type="button"
                className="block overflow-hidden"
                style={{ borderRadius: 'var(--r-sm)', border: '1px solid var(--line-strong)', background: 'var(--surface-3)' }}
                onClick={() => setOpen(a)}
                title={label}
                aria-label={`크게 보기: ${label}`}
              >
                <img
                  src={attachmentUrl(taskId, a.index)}
                  alt=""
                  loading="lazy"
                  width={88}
                  height={88}
                  className="block h-[88px] w-[88px] object-cover"
                  style={a.inheritedFrom ? { opacity: 0.85 } : undefined}
                />
              </button>
            </li>
          );
        })}
      </ul>
      {open && <PhotoViewer taskId={taskId} attachment={open} onClose={() => setOpen(null)} />}
    </section>
  );
}

/**
 * One picture, large, over the page. The browser's own modal dialog keeps
 * focus inside and closes on Esc; `aria-modal` also tells the list's
 * keyboard shortcuts to stay quiet while it is open.
 */
function PhotoViewer({ taskId, attachment, onClose }: { taskId: string; attachment: TaskAttachment; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    // No close() on cleanup: taking the element out of the page ends the modal
    // by itself, and a close() there would fire onClose on React's dev re-run.
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);
  const name = attachment.name ?? `사진 ${attachment.index + 1}`;

  return (
    <dialog
      ref={ref}
      aria-modal="true"
      aria-label={name}
      onClose={onClose}
      // A click on the dim area around the picture closes it.
      onClick={(e) => {
        if (e.target === e.currentTarget) ref.current?.close();
      }}
      className="m-auto max-h-[92vh] max-w-[92vw] p-0 backdrop:bg-black/70"
      style={{ background: 'var(--surface-1)', border: '1px solid var(--line-strong)', borderRadius: 'var(--r-lg)', color: 'var(--text-1)' }}
    >
      <div className="flex items-center justify-between gap-4 px-4 py-2" style={{ borderBottom: '1px solid var(--line)' }}>
        <span className="min-w-0 truncate text-[14px]">
          {name}
          {attachment.inheritedFrom && (
            <span className="ml-2 text-[13px]" style={{ color: 'var(--text-3)' }}>
              이전 작업에서 이어받은 사진
            </span>
          )}
        </span>
        <span className="flex shrink-0 items-center gap-3">
          <a className="btn-quiet text-[13px]" href={attachmentUrl(taskId, attachment.index)} target="_blank" rel="noopener noreferrer">
            새 창에서 열기
          </a>
          <button type="button" className="btn-ghost" onClick={() => ref.current?.close()} autoFocus>
            닫기
          </button>
        </span>
      </div>
      <img
        src={attachmentUrl(taskId, attachment.index)}
        alt={name}
        className="block h-auto max-h-[calc(92vh-56px)] w-auto max-w-[92vw] object-contain"
      />
    </dialog>
  );
}
