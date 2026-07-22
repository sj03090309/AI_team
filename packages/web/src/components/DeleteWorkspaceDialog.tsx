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
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(10, 6, 24, 0.6)', backdropFilter: 'blur(4px)' }}
      onClick={onClose}
    >
      <div
        className="panel w-full max-w-[460px] p-5"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-title"
      >
        <h3 id="delete-title" className="text-sm font-medium text-red-300">
          결과물을 삭제할까요?
        </h3>

        {!info && !error && <p className="mt-3 text-xs text-slate-500">확인 중…</p>}

        {info && (
          <>
            <p className="mt-3 text-[13px] leading-relaxed text-slate-300">
              <span className="font-mono text-slate-100">{info.workspacePath}</span> 폴더를
              <span className="text-slate-100"> 휴지통으로</span> 보냅니다. Finder 휴지통에서 되돌릴 수
              있어요.
            </p>

            {info.blockedReason ? (
              <p className="mt-3 rounded-lg border border-red-400/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                삭제할 수 없어요 — {info.blockedReason}
              </p>
            ) : (
              <>
                {info.affectedTasks.length > 1 && (
                  <div className="mt-3 rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2">
                    <p className="text-xs font-medium text-amber-200">
                      이 폴더를 쓰는 작업 {info.affectedTasks.length}개가 함께 사라집니다
                    </p>
                    <ul className="mt-1 space-y-0.5 text-[11px] text-amber-200/80">
                      {info.affectedTasks.map((t) => (
                        <li key={t.id}>· {t.title || '(제목 없음)'}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <label className="mt-4 block text-[11px] text-slate-500" htmlFor="delete-confirm">
                  확인을 위해 폴더명 <span className="font-mono text-slate-300">{info.folderName}</span> 을
                  입력하세요
                </label>
                <input
                  id="delete-confirm"
                  className="field mt-1 w-full font-mono"
                  value={confirmText}
                  onChange={(e) => setConfirmText(e.target.value)}
                  placeholder={info.folderName}
                  disabled={busy}
                  autoFocus
                />
              </>
            )}

            {info.githubUrl && (
              <p className="mt-3 text-[11px] leading-relaxed text-slate-500">
                GitHub 저장소는 여기서 지우지 않아요.{' '}
                <a
                  className="text-violet-300 underline hover:text-violet-200"
                  href={`${info.githubUrl}/settings`}
                  target="_blank"
                  rel="noreferrer"
                >
                  GitHub 설정에서 삭제
                </a>
                {' '}— GitHub의 확인 절차를 거칩니다.
              </p>
            )}
          </>
        )}

        {error && <p className="mt-3 text-xs text-red-400">{error}</p>}

        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>
            취소
          </button>
          <button
            type="button"
            className="rounded-xl border border-red-400/40 bg-red-500/15 px-4 py-2 text-sm font-medium text-red-200 transition hover:bg-red-500/25 disabled:cursor-not-allowed disabled:border-white/10 disabled:bg-white/[0.04] disabled:text-slate-600"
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
