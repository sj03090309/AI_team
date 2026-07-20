import { useEffect, useState } from 'react';
import { useRunStore } from '../store/runStore';

/** Rough estimate of a Pro rate-limit window's token budget — we can't read the
 * real limit, so the bar is only a loose gauge (the real gate is the live
 * rate-limit signal, not this number). Mirrors DEFAULT_TOKEN_BUDGET. */
const WINDOW_ESTIMATE = 200_000;

function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

function formatCountdown(targetIso: string | null, now: number): string | null {
  if (!targetIso) return null;
  const ms = new Date(targetIso).getTime() - now;
  if (ms <= 0) return '곧';
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h > 0 ? `${h}시간 ` : ''}${m}분 ${s}초`;
}

export function QuotaMeter() {
  const quota = useRunStore((s) => s.quota);
  const authErrorMessage = useRunStore((s) => s.authErrorMessage);
  const now = useNow();

  const used = quota?.windowTokensUsed ?? 0;
  const ratio = Math.min(used / WINDOW_ESTIMATE, 1);
  const sleeping = quota?.sleeping ?? false;
  const wakeIn = sleeping ? formatCountdown(quota?.sleepUntil ?? null, now) : null;
  const resetIn = formatCountdown(quota?.windowResetAt ?? null, now);

  return (
    <section className="flex flex-col gap-4 rounded-lg border border-slate-800 bg-slate-900/60 p-4">
      <div className="flex items-center justify-between">
        <h2 className="text-xs font-medium uppercase tracking-wide text-slate-400">토큰 한도</h2>
        <span
          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
            sleeping ? 'bg-indigo-800 text-indigo-100' : 'bg-emerald-800 text-emerald-100'
          }`}
        >
          {sleeping ? '자는 중' : '가동 중'}
        </span>
      </div>

      {authErrorMessage && (
        <div className="rounded-md border border-red-600 bg-red-950/70 p-2 text-xs text-red-200">
          🔑 로그인 열쇠 문제로 멈췄어요. 터미널에서 <code className="font-mono">claude setup-token</code> 으로
          다시 발급받아 <code className="font-mono">.env</code> 의 <code className="font-mono">CLAUDE_CODE_OAUTH_TOKEN</code>
          을 바꾼 뒤 서버를 재시작하세요.
        </div>
      )}

      {sleeping && (
        <div className="rounded-md border border-indigo-600 bg-indigo-950/70 p-3 text-sm text-indigo-100">
          <div className="font-semibold">😴 한도 소진 — 자는 중</div>
          {wakeIn && (
            <div className="mt-1 text-xs text-indigo-300">
              약 <span className="font-mono text-indigo-100">{wakeIn}</span> 후 자동으로 깨어나 이어서 작업합니다.
            </div>
          )}
        </div>
      )}

      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between text-xs text-slate-400">
          <span>이번 창에서 사용 (대략)</span>
          <span className="font-mono text-slate-300">{used.toLocaleString()} 토큰</span>
        </div>
        <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
          <div
            className={`h-full transition-all ${sleeping ? 'bg-indigo-500' : ratio >= 0.8 ? 'bg-amber-500' : 'bg-sky-500'}`}
            style={{ width: `${ratio * 100}%` }}
          />
        </div>
        <span className="text-[10px] text-slate-600">
          정확한 한도는 알 수 없어 추정치예요. 실제 멈춤은 Claude의 한도 신호로 판단합니다.
        </span>
      </div>

      {resetIn && !sleeping && (
        <div className="text-xs text-slate-400">
          한도 리셋까지 <span className="font-mono text-slate-200">{resetIn}</span>
        </div>
      )}
    </section>
  );
}
