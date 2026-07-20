import { useEffect, useState } from 'react';
import { useRunStore } from '../store/runStore';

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
    <section className="panel flex flex-col gap-4 p-5">
      <div className="flex items-center justify-between">
        <h2 className="h-label">토큰 한도</h2>
        <span
          className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${
            sleeping ? 'bg-indigo-500/10 text-indigo-300' : 'bg-emerald-500/10 text-emerald-300'
          }`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${sleeping ? 'bg-indigo-400' : 'bg-emerald-400'}`} />
          {sleeping ? '휴식 중' : '가동 중'}
        </span>
      </div>

      {authErrorMessage && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/[0.06] p-3 text-xs leading-relaxed text-red-200">
          로그인 열쇠 문제로 멈췄어요. 터미널에서 <code className="rounded bg-black/30 px-1 font-mono">claude setup-token</code>{' '}
          으로 다시 발급받아 <code className="rounded bg-black/30 px-1 font-mono">.env</code> 를 바꾼 뒤 서버를 재시작하세요.
        </div>
      )}

      {sleeping && (
        <div className="rounded-lg border border-indigo-500/25 bg-indigo-500/[0.06] p-3">
          <div className="text-[13px] font-medium text-indigo-100">한도 소진 — 휴식 중</div>
          {wakeIn && (
            <div className="mt-1 text-xs text-indigo-300/90">
              약 <span className="font-mono text-indigo-100">{wakeIn}</span> 후 자동으로 깨어나 이어서 작업해요.
            </div>
          )}
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between text-xs text-slate-400">
          <span>이번 창에서 사용</span>
          <span className="font-mono tabular-nums text-slate-300">{used.toLocaleString()}</span>
        </div>
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
          <div
            className={`h-full rounded-full transition-all ${
              sleeping ? 'bg-indigo-400' : ratio >= 0.8 ? 'bg-amber-400' : 'bg-indigo-500'
            }`}
            style={{ width: `${Math.max(ratio * 100, 2)}%` }}
          />
        </div>
        <p className="text-[10px] text-slate-600">추정치 · 실제 멈춤은 Claude의 한도 신호로 판단해요.</p>
      </div>

      {resetIn && !sleeping && (
        <div className="text-xs text-slate-400">
          한도 리셋까지 <span className="font-mono text-slate-200">{resetIn}</span>
        </div>
      )}
    </section>
  );
}
