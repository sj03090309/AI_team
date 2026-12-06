import { useMemo } from 'react';
import { compactCount } from '../../format';
import { clock, gauge, hm, windowProgress } from '../../quotaWindow';
import { useRunStore } from '../../store/runStore';
import { useNow } from '../../useNow';
import { groupCounts } from '../taskQueue/queueGroups';
import { useQueueRows } from '../taskQueue/useQueueRows';
import { etaLabel } from './statusModel';
import { useForecast } from './useForecast';

/** Focuses an input by id, if it is on the page. */
function focusInput(id: string): void {
  const el = document.getElementById(id);
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    el.focus();
    el.scrollIntoView({ block: 'nearest' });
  }
}

/**
 * The one-line status bar across the top: is the team working, what waits on
 * the owner, how far the usage window has run, when the queue should be done.
 * These are the only counts of running / mine / waiting on the page's header;
 * the groups below carry their own, per group.
 */
export function StatusLine() {
  const quota = useRunStore((s) => s.quota);
  const hydrated = useRunStore((s) => s.hydrated);
  const now = useNow(30_000);
  const rows = useQueueRows();
  const forecast = useForecast();

  const counts = useMemo(() => groupCounts(rows), [rows]);
  const win = windowProgress(quota, now);
  const codex = quota?.codex;
  const eta = etaLabel(forecast?.etaAt, now);
  const working = counts.run > 0;
  // No quota after the first load means that load failed: say "unknown", not 0.
  const known = hydrated && quota !== null;
  const num = (n: number) => (known ? n : '–');

  return (
    <header className="term-bar z-20 md:sticky md:top-0">
      <div className="mx-auto flex max-w-[1080px] flex-wrap items-center gap-x-6 gap-y-2 px-5 py-2">
        <h1 className="text-[13px] font-bold" style={{ color: 'var(--accent)' }}>
          aiteam
        </h1>

        <span className="nums flex items-center gap-2" title="지금 실제로 일하고 있는 작업 수">
          <span
            aria-hidden="true"
            className={working ? 'animate-pulse' : ''}
            style={{ color: working ? 'var(--accent)' : 'var(--text-3)' }}
          >
            ●
          </span>
          <span style={{ color: 'var(--text-2)' }}>
            일하는 중 <b style={{ color: 'var(--text-1)' }}>{num(counts.run)}</b>
          </span>
        </span>

        <span className="nums flex items-center gap-2" title="내가 봐주거나 눌러줘야 하는 작업 수">
          <span aria-hidden="true" style={{ color: counts.mine > 0 ? 'var(--warn)' : 'var(--text-3)' }}>
            !
          </span>
          <span style={{ color: counts.mine > 0 ? 'var(--warn)' : 'var(--text-2)' }}>
            내 차례 <b>{num(counts.mine)}</b>
          </span>
        </span>

        <span className="nums flex items-center gap-2" title="순서를 기다리는 작업 수">
          <span aria-hidden="true" style={{ color: 'var(--text-3)' }}>
            ·
          </span>
          <span style={{ color: 'var(--text-2)' }}>
            대기 <b style={{ color: 'var(--text-1)' }}>{num(counts.wait)}</b>
          </span>
        </span>

        {/* Claude's window. A clock, not a "% used": the real cap is unknown. */}
        {quota && (
          <span
            className="nums flex flex-wrap items-center gap-x-2 whitespace-nowrap"
            title={`Claude 사용 창 — 다섯 시간마다 다시 채워져요. 이번 창에서 쓴 양 ${quota.windowTokensUsed.toLocaleString()} 토큰`}
          >
            <span style={{ color: 'var(--text-3)' }}>claude</span>
            {quota.sleeping && quota.sleepUntil ? (
              <span style={{ color: 'var(--warn)' }}>쉬는 중 → {clock(quota.sleepUntil)} 깨어남</span>
            ) : win ? (
              <>
                <span aria-hidden="true" style={{ color: 'var(--accent)', letterSpacing: '-0.5px' }}>
                  {gauge(win.frac)}
                </span>
                <span style={{ color: 'var(--text-2)' }}>{hm(win.elapsedMs)}/5:00</span>
                <span style={{ color: 'var(--text-3)' }}>리셋 {clock(win.resetAt)}</span>
              </>
            ) : (
              <span style={{ color: 'var(--text-3)' }}>창 열리기 전</span>
            )}
            <span style={{ color: 'var(--text-3)' }}>· {compactCount(quota.windowTokensUsed)}</span>
          </span>
        )}

        {codex && (
          <span className="nums flex items-center gap-2" title="Codex(ChatGPT 구독) 사용 창 — Claude와 따로 채워져요">
            <span style={{ color: 'var(--text-3)' }}>codex</span>
            {codex.sleeping && codex.sleepUntil ? (
              <span style={{ color: 'var(--warn)' }}>쉬는 중 → {clock(codex.sleepUntil)}</span>
            ) : (
              <span style={{ color: 'var(--text-2)' }}>{compactCount(codex.windowTokensUsed)}</span>
            )}
          </span>
        )}

        {/* Only when the server has a real guess. The tooltip says how it was made. */}
        {eta && forecast && (
          <span className="nums flex items-center gap-2" title={forecast.basis}>
            <span style={{ color: 'var(--text-3)' }}>끝 예상</span>
            <b style={{ color: 'var(--text-1)' }}>{eta}</b>
            <span className="sr-only">{forecast.basis}</span>
          </span>
        )}

        <button
          type="button"
          className="term-btn term-btn-primary ml-auto"
          onClick={() => focusInput('task-composer-input')}
        >
          <kbd className="kbd">n</kbd> 새 작업
        </button>
      </div>
    </header>
  );
}
