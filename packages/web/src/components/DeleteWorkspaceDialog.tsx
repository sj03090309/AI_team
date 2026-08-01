import { useEffect, useState } from 'react';
import { deleteWorkspace, getDeleteInfo, type DeleteInfo } from '../api/client';

/**
 * Confirmation for the one action in this app that destroys a whole project.
 *
 * Deliberately heavier than a browser confirm(): it names every task that
 * loses its result first (follow-up tasks share their parent's folder, so the
 * blast radius is routinely larger than the row that was clicked), and the
 * button stays disabled until the folder name is typed back. The GitHub
 * repository is linked, never deleted from here — that is GitHub's own
 * confirmation flow, and this server holds no token that could do it.
 */
export function DeleteWorkspaceDialog({
  taskId,
  onClose,
  onDeleted,
}: {
  taskId: string;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [info, setInfo] = useState<DeleteInfo | null>(null);
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getDeleteInfo(taskId)
      .then(setInfo)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [taskId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function handleDelete() {
    if (!info) return;
    setBusy(true);
    setError(null);
    try {
      await deleteWorkspace(taskId, confirmText.trim());
      onDeleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  const ready = info != null && !info.blockedReason && confirmText.trim() === info.folderName;

  return (
    <div
      className="anim-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{
        background: 'rgba(6, 4, 14, 0.72)',
        backdropFilter: 'blur(8px) saturate(120%)',
        WebkitBackdropFilter: 'blur(8px) saturate(120%)',
      }}
      onClick={onClose}
    >
      <div
        className="panel anim-dialog w-full max-w-[480px] p-6"
        style={{ boxShadow: 'var(--elev-3), inset 0 1px 0 rgba(255,255,255,0.07)' }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-title"
      >
        <div className="flex items-start gap-3">
          <span
            className="flex h-9 w-9 shrink-0 items-center justify-center text-[17px]"
            style={{ borderRadius: 'var(--r-md)', background: 'var(--danger-dim)' }}
            aria-hidden="true"
          >
            🗑️
          </span>
          <div className="min-w-0">
            <h3 id="delete-title" className="text-[15px] font-semibold" style={{ color: 'var(--text-1)' }}>
              결과물을 삭제할까요?
            </h3>
            <p className="mt-0.5 text-[12.5px]" style={{ color: 'var(--text-3)' }}>
              되돌릴 수 있지만, 신중하게 결정해 주세요.
            </p>
          </div>
        </div>

        {!info && !error && (
          <p className="mt-4 text-[13px]" style={{ color: 'var(--text-3)' }}>
            확인 중…
          </p>
        )}

        {info && (
          <>
            <p className="mt-4 text-[13.5px] leading-relaxed" style={{ color: 'var(--text-2)' }}>
              <span className="break-all font-mono text-[12.5px]" style={{ color: 'var(--text-1)' }}>
                {info.workspacePath}
              </span>{' '}
              폴더를 <span style={{ color: 'var(--text-1)' }}>휴지통으로</span> 보냅니다. Finder 휴지통에서
              되돌릴 수 있어요.
            </p>

            {info.blockedReason ? (
              <p
                className="mt-4 px-3.5 py-2.5 text-[13px]"
                style={{
                  borderRadius: 'var(--r-md)',
                  border: '1px solid rgba(242,112,127,0.3)',
                  background: 'var(--danger-dim)',
                  color: '#ffd9de',
                }}
              >
                삭제할 수 없어요 — {info.blockedReason}
              </p>
            ) : (
              <>
                {info.affectedTasks.length > 1 && (
                  <div
                    className="mt-4 px-3.5 py-3"
                    style={{
                      borderRadius: 'var(--r-md)',
                      border: '1px solid rgba(224,176,80,0.3)',
                      background: 'var(--warn-dim)',
                    }}
                  >
                    <p className="text-[13px] font-semibold" style={{ color: 'var(--warn)' }}>
                      ⚠ 이 폴더를 쓰는 작업 {info.affectedTasks.length}개가 함께 사라집니다
                    </p>
                    <ul className="mt-1.5 space-y-1 text-[12.5px]" style={{ color: 'var(--text-2)' }}>
                      {info.affectedTasks.map((t) => (
                        <li key={t.id} className="truncate">
                          · {t.title || '(제목 없음)'}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <label
                  className="mt-5 block text-[12.5px]"
                  style={{ color: 'var(--text-3)' }}
                  htmlFor="delete-confirm"
                >
                  확인을 위해 폴더 이름{' '}
                  <span className="font-mono" style={{ color: 'var(--text-1)' }}>
                    {info.folderName}
                  </span>{' '}
                  을 입력하세요
                </label>
                <input
                  id="delete-confirm"
                  className="field mt-1.5 font-mono"
                  value={confirmText}
                  onChange={(e) => setConfirmText(e.target.value)}
                  placeholder={info.folderName}
                  disabled={busy}
                  autoFocus
                />
              </>
            )}

            {info.githubUrl && (
              <p className="mt-4 text-[12.5px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
                GitHub 저장소는 여기서 지우지 않아요.{' '}
                <a
                  className="underline"
                  style={{ color: 'var(--accent-hi)' }}
                  href={`${info.githubUrl}/settings`}
                  target="_blank"
                  rel="noreferrer"
                >
                  GitHub 설정에서 삭제
                </a>{' '}
                — GitHub의 확인 절차를 거칩니다.
              </p>
            )}
          </>
        )}

        {error && (
          <p className="mt-4 text-[13px]" style={{ color: 'var(--danger)' }} role="alert">
            {error}
          </p>
        )}

        <div className="mt-6 flex justify-end gap-2.5">
          <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>
            취소
          </button>
          <button
            type="button"
            className="btn-danger"
            onClick={handleDelete}
            disabled={!ready || busy}
          >
            {busy ? '삭제 중…' : '휴지통으로 보내기'}
          </button>
        </div>
      </div>
    </div>
  );
}
