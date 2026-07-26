import { useEffect, useState } from 'react';
import { jobKo, roleKo } from '../agents';
import { usePageVisible } from '../usePageVisible';
import { useRunStore, type StageUiStatus } from '../store/runStore';

const STAGE_LABEL: Record<StageUiStatus, string> = {
  pending: '차례 기다리는 중',
  running: '하는 중',
  done: '끝',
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
            <span className="text-[13px] text-slate-500">지금은 하는 일이 없어요 — 아래에 할 일을 적어주세요.</span>
          )}
        </div>

        <span
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${
            sleeping ? 'bg-violet-400/10 text-violet-200' : 'bg-teal-400/10 text-teal-200'
          }`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${sleeping ? 'bg-violet-400' : 'bg-teal-300'}`} />
          {sleeping ? (wakeIn ? `${wakeIn} 뒤에 다시 시작` : '쉬는 중') : '일하는 중'}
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
              <p className="mb-1 text-[12px] text-slate-500">내가 맡긴 일</p>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-black/20 p-3 font-sans text-[12px] leading-relaxed text-slate-300">
                {currentRun.task}
              </pre>
            </div>
          )}

          {authError && (
            <div className="mb-3 rounded-lg border border-red-500/30 bg-red-500/[0.06] p-3 text-[13px] leading-relaxed text-red-200">
              <p className="font-medium">로그인이 풀려서 멈췄어요.</p>
              <p className="mt-1 text-red-200/85">
                터미널에서 <code className="rounded bg-black/30 px-1 font-mono">claude setup-token</code> 을 실행해 새 열쇠를
                받고, <code className="rounded bg-black/30 px-1 font-mono">.env</code> 파일에 붙여넣은 뒤 서버를 껐다 켜면
                다시 이어서 해요.
              </p>
            </div>
          )}

          {stages.length > 0 ? (
            <ul className="flex flex-col gap-2">
              {stages.map((s) => (
                <li key={s.stage} className="flex items-center gap-3">
                  <span className={`h-2 w-2 shrink-0 rounded-full ${dot(s.status)}`} />
                  <span className="w-24 shrink-0 text-[13px] text-slate-200">{roleKo(s.stage)}</span>
                  <span className="truncate text-[12px] text-slate-500">{jobKo(s.stage)}</span>
                  <span className="ml-auto shrink-0 text-[12px] text-slate-400">{label(s.status)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[13px] text-slate-500">아직 누가 맡을지 정해지지 않았어요.</p>
          )}

          {/* Quota is the one place raw numbers used to leak through ("토큰",
              "창", "리셋"). They are still useful to the owner, so keep the
              numbers but say what they mean in ordinary words. */}
          <div className="mt-4 flex flex-wrap gap-x-6 gap-y-1.5 border-t border-white/[0.05] pt-3 text-[12px] text-slate-500">
            {currentRun && (
              <>
                <span>
                  지금 일하는 사람: <span className="text-slate-300">{running ? roleKo(running.stage) : '—'}</span>
                </span>
                <span title="이 일을 하면서 지금까지 쓴 사용량이에요">
                  이 일에 쓴 양: <span className="text-slate-300">{currentRun.tokensUsed.toLocaleString()}</span>
                </span>
              </>
            )}
            <span title="정해진 시간마다 쓸 수 있는 양이 다시 채워져요">
              이번 시간에 쓴 양: <span className="text-slate-300">{(quota?.windowTokensUsed ?? 0).toLocaleString()}</span>
            </span>
            {resetIn && !sleeping && (
              <span>
                사용량이 다시 채워지기까지 <span className="text-slate-300">{resetIn}</span>
              </span>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
