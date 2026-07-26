import { useEffect, useState } from 'react';
import { roleKo } from '../agents';
import { usePageVisible } from '../usePageVisible';
import { useRunStore, type StageUiStatus } from '../store/runStore';

const STAGE_LABEL: Record<StageUiStatus, string> = {
  pending: '대기',
  running: '진행 중',
  done: '완료',
  failed: '멈춤',
};
const STAGE_DOT: Record<StageUiStatus, string> = {
  pending: 'bg-slate-600',
  running: 'bg-violet-300 animate-pulse',
  done: 'bg-teal-300',
  failed: 'bg-red-400',
};

function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  const visible = usePageVisible();
  useEffect(() => {
    // No point ticking a countdown nobody can see; re-sync on return.
    if (!visible) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms, visible]);
  return now;
}

function countdown(iso: string | null | undefined, now: number): string | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - now;
  if (ms <= 0) return '곧';
  const t = Math.floor(ms / 1000);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  return `${h > 0 ? `${h}시간 ` : ''}${m}분 ${t % 60}초`;
}

/** One slim strip with the current run + quota state, and a collapsible detail view. */
export function StatusBar() {
  const currentRun = useRunStore((s) => s.currentRun);
  const stages = useRunStore((s) => s.stages);
  const quota = useRunStore((s) => s.quota);
  const authError = useRunStore((s) => s.authErrorMessage);
  const [open, setOpen] = useState(false);
  const now = useNow();

  const sleeping = quota?.sleeping ?? false;
  const doneCount = stages.filter((s) => s.status === 'done').length;
  const running = stages.find((s) => s.status === 'running');
  const wakeIn = sleeping ? countdown(quota?.sleepUntil, now) : null;
  const resetIn = countdown(quota?.windowResetAt, now);

  const label = (st: StageUiStatus) => (sleeping && st === 'running' ? '휴식' : STAGE_LABEL[st]);
  const dot = (st: StageUiStatus) => (sleeping && st === 'running' ? 'bg-violet-400' : STAGE_DOT[st]);

  return (
    <section className="panel">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {currentRun ? (
            <>
              {/* Task prompts are often several paragraphs (a follow-up carries
                  the whole prior brief). `truncate` cut that to one line, so
                  you couldn't tell what the team was working on. Two wrapped
                  lines here; the full text lives in the expanded panel below,
                  which is what the 자세히 toggle is for. */}
              <span className="line-clamp-2 min-w-0 break-words text-[13px] leading-relaxed text-slate-200">
                {currentRun.task}
              </span>
              {stages.length > 0 && (
                <span className="flex shrink-0 items-center gap-1">
                  {stages.map((s) => (
                    <span
                      key={s.stage}
                      className={`h-1.5 w-1.5 rounded-full ${dot(s.status)}`}
                      title={`${roleKo(s.stage)} · ${label(s.status)}`}
                    />
                  ))}
                  <span className="ml-1 text-[11px] text-slate-500">
                    {doneCount}/{stages.length}
                  </span>
                </span>
              )}
            </>
          ) : (
            <span className="text-[13px] text-slate-500">진행 중인 작업이 없어요 — 아래 큐에 추가해 보세요.</span>
          )}
        </div>

        <span
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${
            sleeping ? 'bg-violet-400/10 text-violet-200' : 'bg-teal-400/10 text-teal-200'
          }`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${sleeping ? 'bg-violet-400' : 'bg-teal-300'}`} />
          {sleeping ? (wakeIn ? `${wakeIn} 후 재개` : '휴식 중') : '가동 중'}
        </span>

        <button type="button" className="btn-ghost shrink-0" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? '접기 ▴' : '자세히 ▾'}
        </button>
      </div>

      {open && (
        <div className="border-t border-white/[0.06] px-5 py-4">
          {/* The header clamps the brief to two lines; this is where you read
              all of it. Scrolls rather than growing without bound. */}
          {currentRun && (
            <div className="mb-4">
              <p className="mb-1 text-[11px] text-slate-500">맡긴 일</p>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-black/20 p-3 font-sans text-[12px] leading-relaxed text-slate-300">
                {currentRun.task}
              </pre>
            </div>
          )}

          {authError && (
            <div className="mb-3 rounded-lg border border-red-500/30 bg-red-500/[0.06] p-3 text-xs text-red-200">
              로그인 열쇠 문제로 멈췄어요. <code className="font-mono">claude setup-token</code> 으로 다시 발급받아{' '}
              <code className="font-mono">.env</code> 를 바꾼 뒤 서버를 재시작하세요.
            </div>
          )}

          {stages.length > 0 ? (
            <ul className="flex flex-col gap-2">
              {stages.map((s) => (
                <li key={s.stage} className="flex items-center gap-3">
                  <span className={`h-2 w-2 shrink-0 rounded-full ${dot(s.status)}`} />
                  <span className="w-14 text-[13px] text-slate-200">{roleKo(s.stage)}</span>
                  <span className="font-mono text-[11px] text-slate-500">{s.stage}</span>
                  <span className="ml-auto text-[11px] text-slate-400">{label(s.status)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-slate-500">아직 단계 정보가 없어요.</p>
          )}

          <div className="mt-4 flex flex-wrap gap-x-6 gap-y-1.5 border-t border-white/[0.05] pt-3 text-[11px] text-slate-500">
            {currentRun && (
              <>
                <span>
                  현재 단계: <span className="text-slate-300">{running ? roleKo(running.stage) : '—'}</span>
                </span>
                <span>
                  이 작업 토큰: <span className="font-mono text-slate-300">{currentRun.tokensUsed.toLocaleString()}</span>
                </span>
              </>
            )}
            <span>
              이번 창 사용:{' '}
              <span className="font-mono text-slate-300">{(quota?.windowTokensUsed ?? 0).toLocaleString()}</span>
            </span>
            {resetIn && !sleeping && (
              <span>
                한도 리셋까지 <span className="font-mono text-slate-300">{resetIn}</span>
              </span>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
