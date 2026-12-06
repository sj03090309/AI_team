import { compactCount } from '../../format';
import { clock, gauge, hm, windowProgress } from '../../quotaWindow';
import { selectTeamState, useRunStore } from '../../store/runStore';
import { useNow } from '../../useNow';

const ACTIVITY_COLOR = {
  working: 'var(--accent)',
  sleeping: 'var(--warn)',
  idle: 'var(--text-3)',
} as const;

/** Focuses an input by id, if it is on the page. */
function focusInput(id: string): void {
  const el = document.getElementById(id);
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    el.focus();
    el.scrollIntoView({ block: 'nearest' });
  }
}

/**
 * The one-line status bar across the top (M54) — what a TUI shows in its
 * first row: is the team working, how far the usage window has run, and
 * whether Codex is resting. Replaces the four big number cards.
 */
export function StatusLine() {
  const tasks = useRunStore((s) => s.tasks);
  const quota = useRunStore((s) => s.quota);
  const currentRun = useRunStore((s) => s.currentRun);
  const hydrated = useRunStore((s) => s.hydrated);
  const now = useNow(30_000);

  const team = selectTeamState({ tasks, quota, currentRun });
  const win = windowProgress(quota, now);
  const codex = quota?.codex;
  const done = tasks.filter((t) => t.status === 'completed').length;
  const needsMe = tasks.filter((t) => t.status === 'needs-review' || t.status === 'failed').length;

  return (
    <header className="term-bar sticky top-0 z-20">
      <div className="mx-auto flex max-w-[1680px] flex-wrap items-center gap-x-5 gap-y-1 px-3 py-2">
        <span className="font-bold" style={{ color: 'var(--text-1)' }}>
          aiteam
        </span>

        <span className="flex items-center gap-2" title="팀이 실제로 일하는 중인지, 쉬는 중인지, 할 일이 없는지">
          <span
            aria-hidden="true"
            className={team.activity === 'working' ? 'animate-pulse' : ''}
            style={{ color: ACTIVITY_COLOR[team.activity] }}
          >
            ●
          </span>
          <span style={{ color: 'var(--text-1)' }}>{hydrated ? team.label : '불러오는 중'}</span>
        </span>

        {hydrated && (
          <span className="nums flex items-center gap-3" style={{ color: 'var(--text-3)' }}>
            <span>
              끝낸 일 <b style={{ color: 'var(--text-1)' }}>{done}</b>
            </span>
            {needsMe > 0 && (
              <span style={{ color: 'var(--warn)' }}>
                내 차례 <b>{needsMe}</b>
              </span>
            )}
          </span>
        )}

        {/* Claude's window. A clock, not a "% used": the real cap is unknown. */}
        <span
          className="nums flex items-center gap-2"
          title={`Claude 사용 창 — 다섯 시간마다 다시 채워져요. 이번 창에서 쓴 양 ${(quota?.windowTokensUsed ?? 0).toLocaleString()} 토큰`}
        >
          <span style={{ color: 'var(--text-3)' }}>claude</span>
          {quota?.sleeping && quota.sleepUntil ? (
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
          <span style={{ color: 'var(--text-3)' }}>· {compactCount(quota?.windowTokensUsed ?? 0)}</span>
        </span>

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

        <span className="ml-auto flex items-center gap-2">
          <button type="button" className="term-btn" onClick={() => focusInput('task-search-input')}>
            <kbd className="kbd">/</kbd> 찾기
          </button>
          <button type="button" className="term-btn term-btn-primary" onClick={() => focusInput('task-composer-input')}>
            <kbd className="kbd">n</kbd> 새 작업
          </button>
        </span>
      </div>
    </header>
  );
}
