import { useEffect, useState } from 'react';
import { jobKo, roleKo } from '../agents';
import { usePageVisible } from '../usePageVisible';
import {
  selectTeamState,
  useRunStore,
  type StageUiStatus,
  type TeamActivity,
} from '../store/runStore';

const STAGE_LABEL: Record<StageUiStatus, string> = {
  pending: '차례 기다리는 중',
  running: '하는 중',
  done: '끝',
  failed: '멈춤',
};
/**
 * Chip colours per team state. Idle is deliberately neutral, not green — a
 * finished, empty queue is not an "all good, working away" condition, and
 * colouring it like one is what made the old badge lie.
 */
export const TEAM_CHIP: Record<TeamActivity, React.CSSProperties> = {
  working: { '--chip-fg': 'var(--ok)', '--chip-bg': 'var(--ok-dim)' } as React.CSSProperties,
  sleeping: {
    '--chip-fg': 'var(--accent-hi)',
    '--chip-bg': 'var(--accent-dim)',
  } as React.CSSProperties,
  idle: { '--chip-fg': 'var(--text-3)', '--chip-bg': 'var(--surface-2)' } as React.CSSProperties,
};

/** Dot colours come from the token set so status reads the same everywhere. */
const STAGE_DOT: Record<StageUiStatus, string> = {
  pending: 'var(--text-4)',
  running: 'var(--accent-hi)',
  done: 'var(--ok)',
  failed: 'var(--danger)',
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

/**
 * One labelled figure in the detail panel. A `<dl>` of these replaced a run-on
 * row of "라벨: 값 · 라벨: 값" text, which made four unrelated numbers read as
 * one sentence.
 */
function Stat({
  label,
  value,
  hint,
  numeric = false,
}: {
  label: string;
  value: string;
  hint?: string;
  numeric?: boolean;
}) {
  return (
    <div title={hint}>
      <dt className="text-[12px]" style={{ color: 'var(--text-3)' }}>
        {label}
      </dt>
      <dd
        className={`mt-0.5 text-[14px] font-medium ${numeric ? 'nums' : ''}`}
        style={{ color: 'var(--text-1)' }}
      >
        {value}
      </dd>
    </div>
  );
}

/** One slim strip with the current run + quota state, and a collapsible detail view. */
export function StatusBar() {
  const currentRun = useRunStore((s) => s.currentRun);
  const stages = useRunStore((s) => s.stages);
  const quota = useRunStore((s) => s.quota);
  const tasks = useRunStore((s) => s.tasks);
  const authError = useRunStore((s) => s.authErrorMessage);
  const [open, setOpen] = useState(false);
  const now = useNow();

  const team = selectTeamState({ tasks, quota, currentRun });
  const sleeping = quota?.sleeping ?? false;
  const doneCount = stages.filter((s) => s.status === 'done').length;
  const running = stages.find((s) => s.status === 'running');
  const wakeIn = sleeping ? countdown(quota?.sleepUntil, now) : null;
  const resetIn = countdown(quota?.windowResetAt, now);

  const label = (st: StageUiStatus) => (sleeping && st === 'running' ? '휴식' : STAGE_LABEL[st]);
  const dot = (st: StageUiStatus) =>
    sleeping && st === 'running' ? 'var(--accent)' : STAGE_DOT[st];
  const pct = stages.length > 0 ? Math.round((doneCount / stages.length) * 100) : 0;

  return (
    <section className="panel">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 px-5 py-4">
        {/* min-width forces the chip + toggle onto their own row on a phone
            instead of squeezing the summary into a 2-word column. */}
        <div className="flex min-w-[220px] flex-1 flex-col gap-2">
          {currentRun ? (
            <>
              {/* Task prompts are often several paragraphs (a follow-up carries
                  the whole prior brief). `truncate` cut that to one line, so
                  you couldn't tell what the team was working on. Two wrapped
                  lines here; the full text lives in the expanded panel below,
                  which is what the 자세히 toggle is for. */}
              <span
                className="line-clamp-2 min-w-0 break-words text-[14px] leading-relaxed"
                style={{ color: 'var(--text-2)' }}
              >
                {currentRun.task}
              </span>
              {stages.length > 0 && (
                <div className="flex items-center gap-2.5">
                  {/* A real progress bar reads instantly; a row of tiny dots
                      needed counting. The dots stay as per-stage detail. */}
                  <div
                    className="h-1 min-w-[80px] flex-1 overflow-hidden rounded-full"
                    style={{ background: 'rgba(255,255,255,0.07)' }}
                    role="progressbar"
                    aria-valuenow={doneCount}
                    aria-valuemin={0}
                    aria-valuemax={stages.length}
                    aria-label="작업 진행률"
                  >
                    <div
                      className="h-full rounded-full"
                      style={{
                        width: `${pct}%`,
                        background: sleeping
                          ? 'var(--accent)'
                          : 'linear-gradient(90deg, var(--accent), var(--ok))',
                        transition: 'width var(--dur) var(--ease)',
                      }}
                    />
                  </div>
                  <span className="flex shrink-0 items-center gap-1">
                    {stages.map((s) => (
                      <span
                        key={s.stage}
                        className={`h-1.5 w-1.5 rounded-full ${s.status === 'running' && !sleeping ? 'animate-pulse' : ''}`}
                        style={{ background: dot(s.status) }}
                        title={`${roleKo(s.stage)} · ${label(s.status)}`}
                      />
                    ))}
                  </span>
                  <span className="nums shrink-0 text-[12.5px]" style={{ color: 'var(--text-3)' }}>
                    {doneCount}/{stages.length}
                  </span>
                </div>
              )}
            </>
          ) : (
            <span className="text-[14px]" style={{ color: 'var(--text-3)' }}>
              지금은 하는 일이 없어요 — 아래에 할 일을 적어주세요.
            </span>
          )}
        </div>

        <span className="chip nums" style={TEAM_CHIP[team.activity]}>
          <span className={`chip-dot ${team.activity === 'working' ? 'animate-pulse' : ''}`} />
          {team.activity === 'sleeping' && wakeIn ? `${wakeIn} 뒤에 다시 시작` : team.label}
        </span>

        <button type="button" className="btn-ghost shrink-0" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? '접기' : '자세히'}
          <span aria-hidden="true" style={{ opacity: 0.7 }}>
            {open ? '▴' : '▾'}
          </span>
        </button>
      </div>

      {open && (
        <div className="anim-rise px-5 py-4" style={{ borderTop: '1px solid var(--line)' }}>
          {/* The header clamps the brief to two lines; this is where you read
              all of it. Scrolls rather than growing without bound. */}
          {currentRun && (
            <div className="mb-4">
              <p className="mb-1.5 text-[12.5px]" style={{ color: 'var(--text-3)' }}>
                내가 맡긴 일
              </p>
              <pre
                className="max-h-64 overflow-auto whitespace-pre-wrap break-words p-3.5 font-sans text-[13px] leading-relaxed"
                style={{
                  borderRadius: 'var(--r-md)',
                  background: 'rgba(0,0,0,0.22)',
                  border: '1px solid var(--line)',
                  color: 'var(--text-2)',
                }}
              >
                {currentRun.task}
              </pre>
            </div>
          )}

          {authError && (
            <div
              className="mb-4 p-3.5 text-[13px] leading-relaxed"
              style={{
                borderRadius: 'var(--r-md)',
                border: '1px solid rgba(242,112,127,0.32)',
                background: 'var(--danger-dim)',
                color: '#ffd9de',
              }}
            >
              <p className="font-semibold" style={{ color: 'var(--danger)' }}>
                로그인이 풀려서 멈췄어요.
              </p>
              <p className="mt-1.5">
                터미널에서{' '}
                <code className="rounded px-1.5 py-0.5 font-mono text-[12.5px]" style={{ background: 'rgba(0,0,0,0.35)' }}>
                  claude setup-token
                </code>{' '}
                을 실행해 새 열쇠를 받고,{' '}
                <code className="rounded px-1.5 py-0.5 font-mono text-[12.5px]" style={{ background: 'rgba(0,0,0,0.35)' }}>
                  .env
                </code>{' '}
                파일에 붙여넣은 뒤 서버를 껐다 켜면 다시 이어서 해요.
              </p>
            </div>
          )}

          {stages.length > 0 ? (
            <ul className="flex flex-col">
              {stages.map((s, i) => (
                <li
                  key={s.stage}
                  className="flex items-center gap-3 py-2.5"
                  style={i > 0 ? { borderTop: '1px solid var(--line)' } : undefined}
                >
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${s.status === 'running' && !sleeping ? 'animate-pulse' : ''}`}
                    style={{ background: dot(s.status) }}
                  />
                  <span className="w-24 shrink-0 text-[13.5px] font-medium" style={{ color: 'var(--text-1)' }}>
                    {roleKo(s.stage)}
                  </span>
                  <span className="truncate text-[12.5px]" style={{ color: 'var(--text-3)' }}>
                    {jobKo(s.stage)}
                  </span>
                  <span
                    className="ml-auto shrink-0 text-[12.5px]"
                    style={{ color: s.status === 'done' ? 'var(--ok)' : 'var(--text-3)' }}
                  >
                    {label(s.status)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[13.5px]" style={{ color: 'var(--text-3)' }}>
              아직 누가 맡을지 정해지지 않았어요.
            </p>
          )}

          {/* Quota is the one place raw numbers used to leak through ("토큰",
              "창", "리셋"). They are still useful to the owner, so keep the
              numbers but say what they mean in ordinary words. */}
          <dl
            className="mt-4 grid grid-cols-2 gap-x-5 gap-y-3 pt-4 sm:grid-cols-4"
            style={{ borderTop: '1px solid var(--line)' }}
          >
            {currentRun && (
              <>
                <Stat label="지금 일하는 사람" value={running ? roleKo(running.stage) : '—'} />
                <Stat
                  label="이 일에 쓴 양"
                  value={currentRun.tokensUsed.toLocaleString()}
                  hint="이 일을 하면서 지금까지 쓴 사용량이에요"
                  numeric
                />
                {/* The SDK reports what this session WOULD have cost on metered
                    API billing. On a subscription login the real charge is $0,
                    so the number is only meaningful framed as what wasn't
                    spent — which is also the honest answer to "왜 이걸 써?". */}
                {currentRun.costUsedUsd > 0 && (
                  <Stat
                    label="아낀 돈"
                    value={`$${currentRun.costUsedUsd.toFixed(2)}`}
                    hint="API로 따로 결제했다면 이만큼 나왔을 금액이에요. 구독이라 실제로는 0원."
                    numeric
                  />
                )}
              </>
            )}
            <Stat
              label="이번 시간에 쓴 양"
              value={(quota?.windowTokensUsed ?? 0).toLocaleString()}
              hint="정해진 시간마다 쓸 수 있는 양이 다시 채워져요"
              numeric
            />
            {resetIn && !sleeping && <Stat label="다시 채워지기까지" value={resetIn} numeric />}
          </dl>
        </div>
      )}
    </section>
  );
}
