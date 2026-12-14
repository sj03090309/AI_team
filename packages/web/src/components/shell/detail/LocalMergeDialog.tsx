import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { LocalMergePreview } from '@aiteam/shared';
import { getLocalMergePreview, LocalMergeError } from '../../../api/client';
import { plainError } from '../../journey/journeyModel';
import { localMergeButton, localMergeFacts } from './taskDetailModel';
import type { TaskActionsController } from './useTaskActions';

const FOCUSABLE = 'button:not([disabled]), a[href], [tabindex="0"]';

const BOX: CSSProperties = { borderRadius: 'var(--r-md)', border: '1px solid var(--line)', background: 'var(--surface-2)' };
const WARN_BOX: CSSProperties = {
  borderRadius: 'var(--r-md)',
  border: '1px solid var(--warn-line)',
  background: 'var(--warn-surface)',
  color: 'var(--warn-text)',
};
const DANGER_BOX: CSSProperties = {
  borderRadius: 'var(--r-md)',
  border: '1px solid color-mix(in srgb, var(--danger) 35%, transparent)',
  background: 'var(--danger-dim)',
  color: 'var(--text-1)',
};

/**
 * 내 폴더에 반영 (M59-E), said before it is done: which folder, which branch it
 * goes onto, which files change. Nothing happens until 반영하기 is pressed.
 * When git refuses (unsaved changes, a conflict that was already undone) the
 * files in the way are listed right here, and the folder is as it was.
 * Dialog manners as elsewhere: focus in and back out, Esc closes, Tab stays inside.
 */
export function LocalMergeDialog({ taskId, ctl }: { taskId: string; ctl: TaskActionsController }) {
  const [preview, setPreview] = useState<LocalMergePreview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ message: string; conflictFiles: string[]; dirtyFiles: string[] } | null>(
    null,
  );
  const dialogRef = useRef<HTMLDivElement>(null);
  const busy = ctl.busy === 'mergeLocal';
  const closeRef = useRef(ctl.closeLocal);
  closeRef.current = ctl.closeLocal;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    let cancelled = false;
    getLocalMergePreview(taskId).then(
      (p) => {
        if (!cancelled) setPreview(p);
      },
      (err: unknown) => {
        if (!cancelled) setLoadError(plainError(err instanceof Error ? err.message : null));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [taskId]);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const root = dialogRef.current;
    root?.focus({ preventScroll: true });
    function onKey(e: KeyboardEvent) {
      e.stopPropagation();
      if (!root) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (!busyRef.current) closeRef.current();
        return;
      }
      if (e.key === 'Tab') {
        const items = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE));
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    }
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  async function confirm() {
    if (!preview || preview.blockedReason || busy) return;
    setRefusal(null);
    const err = await ctl.landLocally();
    if (!err) return; // closed by the hook, the header says how it went
    setRefusal({
      message: plainError(err.message),
      conflictFiles: err instanceof LocalMergeError ? err.conflictFiles : [],
      dirtyFiles: err instanceof LocalMergeError ? err.dirtyFiles : [],
    });
  }

  const facts = preview ? localMergeFacts(preview) : [];
  const button = preview ? localMergeButton(preview) : '반영하기';
  const ready = preview !== null && !preview.blockedReason;
  const moreFiles = preview ? preview.fileCount - preview.files.length : 0;

  return (
    <div
      className="anim-backdrop fixed inset-0 z-50 flex items-start justify-center overflow-y-auto px-3 py-[6vh]"
      style={{ background: 'rgba(5, 8, 9, 0.66)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) ctl.closeLocal();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="local-merge-title"
        aria-describedby="local-merge-desc"
        tabIndex={-1}
        className="panel anim-rise flex w-full max-w-[560px] flex-col break-keep outline-none"
        style={{ boxShadow: 'var(--elev-2)' }}
      >
        <div className="flex items-start gap-3 px-5 py-4" style={{ borderBottom: '1px solid var(--line)' }}>
          <div className="min-w-0 flex-1">
            <h3 id="local-merge-title" className="text-[15px] font-bold" style={{ color: 'var(--text-1)' }}>
              내 폴더에 반영할까요?
            </h3>
            <p id="local-merge-desc" className="mt-1 text-[13px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
              따로 작업 공간에서 만든 결과를 내 폴더에 합쳐요. 누르기 전까지 내 폴더는 그대로예요.
            </p>
          </div>
          <button type="button" className="term-btn shrink-0" onClick={ctl.closeLocal} disabled={busy}>
            <kbd className="kbd">esc</kbd> 닫기
          </button>
        </div>

        <div className="flex flex-col gap-4 px-5 py-4">
          {!preview && !loadError && (
            <p className="text-[13px]" style={{ color: 'var(--text-3)' }} role="status">
              무엇이 바뀌는지 확인하는 중…
            </p>
          )}
          {loadError && (
            <p className="p-3 text-[13px] leading-relaxed" style={DANGER_BOX} role="alert">
              {loadError}
            </p>
          )}

          {preview && (
            <>
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-[13.5px]">
                {facts.map((f) => (
                  <div key={f.label} className="contents">
                    <dt style={{ color: 'var(--text-3)' }}>{f.label}</dt>
                    <dd className="min-w-0 break-all" style={{ color: 'var(--text-1)' }} title={f.title}>
                      {f.value}
                    </dd>
                  </div>
                ))}
              </dl>

              {preview.files.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <p className="text-[13px] font-semibold" style={{ color: 'var(--text-2)' }}>
                    바뀌는 파일
                  </p>
                  <ul
                    className="max-h-[180px] overflow-y-auto px-3 py-2 font-mono text-[12.5px] leading-relaxed"
                    style={{ ...BOX, color: 'var(--text-2)' }}
                    tabIndex={0}
                    aria-label="바뀌는 파일 목록"
                  >
                    {preview.files.map((f) => (
                      <li key={f} className="break-all">
                        {f}
                      </li>
                    ))}
                    {moreFiles > 0 && <li style={{ color: 'var(--text-3)' }}>외 {moreFiles}개</li>}
                  </ul>
                </div>
              )}

              {preview.includes.length > 0 && (
                <div className="flex flex-col gap-1 p-3 text-[13px]" style={BOX}>
                  <p style={{ color: 'var(--text-2)' }}>
                    이 작업은 앞 작업에 이어서 했어요. 앞 작업 {preview.includes.length}개의 결과도 함께 들어와요.
                  </p>
                  <ul className="flex flex-col gap-0.5" style={{ color: 'var(--text-3)' }}>
                    {preview.includes.map((t) => (
                      <li key={t.id} className="truncate">
                        · {t.title || '(제목 없음)'}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {preview.alreadyMerged && !preview.blockedReason && (
                <p className="p-3 text-[13px] leading-relaxed" style={BOX}>
                  이미 내 폴더에 들어와 있어요. 누르면 반영한 걸로 표시만 해요.
                </p>
              )}

              {preview.blockedReason ? (
                <div className="flex flex-col gap-1.5 p-3 text-[13px] leading-relaxed" style={WARN_BOX}>
                  <p className="font-semibold">지금은 반영할 수 없어요</p>
                  <p>{preview.blockedReason}</p>
                  <FileList files={preview.dirtyFiles} label="저장 안 된 파일" />
                </div>
              ) : (
                !preview.alreadyMerged && (
                  <div className="flex flex-col gap-2 text-[13px] leading-relaxed">
                    <p style={{ color: 'var(--text-3)' }}>
                      그대로 앞으로 옮길 수 있으면 옮기고, 아니면 합치는 커밋을 하나 만들어요. 같은 곳을 서로 다르게
                      고쳐서 겹치면, 바로 원래대로 되돌리고 어떤 파일이 겹쳤는지 알려 드려요.
                    </p>
                    {/* M62: the preview does not say which of the two it will be, so the condition is said. */}
                    <p style={{ color: 'var(--warn)' }}>
                      <span aria-hidden="true" className="mr-2 font-bold">
                        !
                      </span>
                      합치는 커밋이 생기는 경우, 합친 결과는 아직 테스트하지 않았어요.
                    </p>
                  </div>
                )
              )}
            </>
          )}

          <div aria-live="polite" className="empty:hidden">
            {refusal && (
              <div className="flex flex-col gap-1.5 p-3 text-[13px] leading-relaxed" style={DANGER_BOX} role="alert">
                <p>{refusal.message}</p>
                <FileList files={refusal.conflictFiles} label="겹친 파일" />
                <FileList files={refusal.dirtyFiles} label="저장 안 된 파일" />
              </div>
            )}
          </div>
        </div>

        <div className="flex justify-end gap-2 px-5 pb-4">
          <button type="button" className="btn-ghost min-h-[40px]" onClick={ctl.closeLocal} disabled={busy}>
            취소
          </button>
          <button type="button" className="btn-primary" onClick={() => void confirm()} disabled={!ready || busy}>
            {busy ? '반영 중…' : button}
          </button>
        </div>
      </div>
    </div>
  );
}

function FileList({ files, label }: { files: string[]; label: string }) {
  if (files.length === 0) return null;
  return (
    <div className="flex flex-col gap-0.5">
      <p className="font-semibold">{label}</p>
      <ul className="max-h-[140px] overflow-y-auto font-mono text-[12.5px]">
        {files.map((f) => (
          <li key={f} className="break-all">
            {f}
          </li>
        ))}
      </ul>
    </div>
  );
}

