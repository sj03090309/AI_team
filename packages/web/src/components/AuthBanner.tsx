import { useState } from 'react';
import { resumeScheduler } from '../api/client';
import { useRunStore } from '../store/runStore';

/**
 * "로그인이 풀려서 멈췄어요" — at the top of the page, where it can't be missed (M46).
 *
 * This is the one stop that never fixes itself: waiting does nothing for a
 * dead token, so the whole queue sits frozen until a person acts. It used to
 * live inside the status panel's collapsed "자세히" section and only arrive as
 * a live event — open the dashboard in the morning and there was no sign of
 * it anywhere, just a queue that never moved.
 *
 * "다시 확인" asks the server to re-read the token from .env, so after
 * `claude setup-token` and a paste the queue starts again without a restart.
 * If the token is still bad, the first stage fails the same way and this
 * banner comes straight back — trying costs nothing.
 */
export function AuthBanner() {
  const message = useRunStore((s) => s.authErrorMessage);
  // Which login broke (M51). Each engine stops on its own; the other carries on.
  const codex = useRunStore((s) => s.quota?.authHalt?.engine) === 'codex';
  const loadQuota = useRunStore((s) => s.loadQuota);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  if (!message) return null;

  async function retry() {
    setBusy(true);
    setNote(null);
    try {
      const r = await resumeScheduler();
      if (!r.tokenReloaded) {
        setNote('.env에서 CLAUDE_CODE_OAUTH_TOKEN을 못 찾았어요. 붙여넣고 저장했는지 확인해 주세요.');
      }
      await loadQuota();
    } catch (err) {
      setNote(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center"
      role="alert"
      style={{
        borderRadius: 'var(--r-md)',
        border: '1px solid color-mix(in srgb, var(--danger) 45%, transparent)',
        background: 'var(--danger-dim)',
        color: 'var(--text-1)',
      }}
    >
      <div className="min-w-0 flex-1 break-words text-[13px] leading-relaxed">
        <p className="text-[13.5px] font-bold" style={{ color: 'var(--danger)' }}>
          <span aria-hidden="true">! </span>
          {codex ? 'Codex 로그인이 풀려서 Codex 작업이 멈춰 있어요' : '로그인이 풀려서 Claude 작업이 멈춰 있어요'}
        </p>
        {codex ? (
          <p className="mt-1">
            터미널에서{' '}
            <code className="rounded px-1.5 py-0.5 font-mono text-[12.5px]" style={{ background: 'var(--bg)', border: '1px solid var(--line)' }}>
              codex login
            </code>{' '}
            으로 ChatGPT 계정에 다시 로그인한 뒤, 오른쪽 버튼을 눌러주세요. Claude 작업은 그대로 돌고 있어요.
          </p>
        ) : (
        <p className="mt-1">
          터미널에서{' '}
          <code className="rounded px-1.5 py-0.5 font-mono text-[12.5px]" style={{ background: 'var(--bg)', border: '1px solid var(--line)' }}>
            claude setup-token
          </code>{' '}
          으로 새 열쇠를 받아{' '}
          <code className="rounded px-1.5 py-0.5 font-mono text-[12.5px]" style={{ background: 'var(--bg)', border: '1px solid var(--line)' }}>
            .env
          </code>
          의 CLAUDE_CODE_OAUTH_TOKEN에 붙여넣고 저장한 뒤, 오른쪽 버튼을 눌러주세요.
        </p>
        )}
        <p className="mt-1 truncate text-[12px]" style={{ color: 'var(--text-3)' }} title={message}>
          {message}
        </p>
        {note && (
          <p className="mt-1.5 text-[12.5px]" style={{ color: 'var(--warn)' }}>
            {note}
          </p>
        )}
      </div>
      <button type="button" className="btn-primary shrink-0" onClick={retry} disabled={busy}>
        {busy ? '확인하는 중…' : '바꿨어요, 다시 시작'}
      </button>
    </section>
  );
}

/**
 * "디스크가 거의 찼어요" (M50) — the scheduler holds new tasks back below
 * AITEAM_MIN_FREE_MB, and a queue that silently stops starting work looks
 * exactly like a broken one. Clears itself: the queue resumes on its own once
 * there is room again, and the next quota refresh drops this.
 */
export function DiskBanner() {
  const disk = useRunStore((s) => s.quota?.disk);
  if (!disk?.low) return null;
  const free = disk.freeMb == null ? '?' : disk.freeMb >= 1024 ? `${(disk.freeMb / 1024).toFixed(1)}GB` : `${disk.freeMb}MB`;
  return (
    <section
      className="px-4 py-3 text-[13px] leading-relaxed"
      role="alert"
      style={{
        borderRadius: 'var(--r-md)',
        border: '1px solid color-mix(in srgb, var(--warn) 45%, transparent)',
        background: 'var(--warn-dim)',
        color: 'var(--text-1)',
      }}
    >
      <p className="text-[13.5px] font-bold" style={{ color: 'var(--warn)' }}>
        <span aria-hidden="true">! </span>
        디스크가 거의 찼어요 (남은 공간 {free})
      </p>
      <p className="mt-1" style={{ color: 'var(--text-2)' }}>
        작업 중에 공간이 바닥나면 설치·커밋이 중간에 실패해서, 새 작업은 시작하지 않고 기다리고 있어요.
        공간을 비우면 저절로 이어서 해요.
      </p>
    </section>
  );
}
