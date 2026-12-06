import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { UsageYieldSettings } from '@aiteam/shared';
import { getUsageYield } from '../../../api/client';
import { useRunStore } from '../../../store/runStore';
import { useNow } from '../../../useNow';
import { etaLabel } from '../../term/statusModel';
import { useForecast } from '../../term/useForecast';
import { claudeUsage, codexUsage } from './usageModel';
import { UsageYieldDialog } from './UsageYieldDialog';
import { yieldSummary } from './usageYieldModel';

/**
 * How much of the usage allowance is left to the team, in one line: Claude,
 * a bar and the % it reported. The words (when it refills, why it waits) are
 * in the tooltip, and on a second line only while the team is held back.
 * A click opens 내 몫 남기기. Codex shows only once it has been used.
 */
export function UsageCard() {
  const quota = useRunStore((s) => s.quota);
  const hydrated = useRunStore((s) => s.hydrated);
  // The countdown is in minutes, so there is no use redrawing it every second.
  const now = useNow(30_000);
  const claude = claudeUsage(quota, hydrated, now);
  const codex = codexUsage(quota, now);
  const resting = claude.kind === 'sleeping';
  const yielding = claude.kind === 'yielding';
  // When the queue should be empty (M55 ⑦) — it used to sit in the top status line.
  const forecast = useForecast();
  const eta = etaLabel(forecast?.etaAt, now);
  // M59 내 몫 남기기: read once for the one-line summary, refreshed by the panel's save.
  const [yieldSettings, setYieldSettings] = useState<UsageYieldSettings | null>(null);
  const [yieldOpen, setYieldOpen] = useState(false);
  useEffect(() => {
    let cancelled = false;
    getUsageYield().then(
      (s) => {
        if (!cancelled) setYieldSettings(s);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, []);

  // The % Claude itself reported (M59), when its window has not refilled yet.
  const pct = claude.usageLine && quota?.usageReading ? Math.round(quota.usageReading.utilizationPct) : null;
  // Without a reported %, the bar is the five-hour window's clock, as before.
  const barPct = pct ?? Math.round(claude.frac * 100);
  const codexShown = codex && (codex.resting || (quota?.codex?.windowTokensUsed ?? 0) > 0);
  const tooltip = [
    claude.text,
    claude.usageLine,
    claude.title,
    yieldSettings ? `내 몫 남기기: ${yieldSummary(yieldSettings)}` : null,
    '눌러서 내 몫 남기기 설정',
  ]
    .filter(Boolean)
    .join('\n');

  // One line — name, bar, % — and a second line only when something is held back.
  return (
    <section aria-label="사용량" className="flex flex-col gap-1.5 px-1">
      {claude.kind === 'loading' ? (
        <div className="skeleton h-[16px]" aria-hidden="true" />
      ) : (
        <>
          <button
            type="button"
            className="flex min-h-[32px] w-full items-center gap-2 rounded-[--r-md] px-2 text-left text-[12.5px] transition-colors duration-[180ms] hover:bg-[--surface-2]"
            style={{ color: 'var(--text-2)' }}
            onClick={() => setYieldOpen(true)}
            aria-haspopup="dialog"
            title={tooltip}
          >
            <span className="shrink-0 font-semibold">Claude</span>
            {claude.kind !== 'unknown' && (
              <span
                role="progressbar"
                aria-label={pct !== null ? 'Claude 사용량' : 'Claude 사용 시간 중 지난 시간'}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={barPct}
                className="h-[4px] min-w-0 flex-1 overflow-hidden"
                style={{ borderRadius: 2, background: 'var(--surface-3)' }}
              >
                <span
                  className="block h-full"
                  style={{
                    width: `${barPct}%`,
                    borderRadius: 2,
                    background: resting ? 'var(--warn)' : 'var(--accent)',
                    transition: 'width var(--dur-slow) var(--ease)',
                  }}
                />
              </span>
            )}
            {pct !== null && <span className="nums shrink-0 text-[12px]">{pct}%</span>}
            <span className="sr-only">
              {claude.text}
              {claude.usageLine ? ` · ${claude.usageLine}` : ''}
            </span>
          </button>
          {(resting || yielding || claude.kind === 'unknown') && (
            <p className="break-words px-2 text-[12.5px] leading-snug" style={{ color: resting ? 'var(--warn)' : 'var(--text-3)' }}>
              {claude.text}
            </p>
          )}
        </>
      )}

      {/* On <body>: the left column can be a sliding drawer, which would trap a fixed dialog inside it. */}
      {yieldOpen &&
        createPortal(<UsageYieldDialog onClose={() => setYieldOpen(false)} onSaved={setYieldSettings} />, document.body)}

      {codexShown && (
        <div
          className="flex items-baseline justify-between gap-2 px-2 text-[12.5px]"
          title="Codex(ChatGPT 구독) 사용 창 — Claude와 따로 채워져요"
        >
          <span className="font-semibold" style={{ color: 'var(--text-2)' }}>
            Codex
          </span>
          <span className="nums min-w-0 truncate" style={{ color: codex.resting ? 'var(--warn)' : 'var(--text-3)' }}>
            {codex.text}
          </span>
        </div>
      )}

      {eta && forecast && (
        <div className="flex items-baseline justify-between gap-2 px-2 text-[12.5px]" title={forecast.basis}>
          <span style={{ color: 'var(--text-3)' }}>끝 예상</span>
          <span className="nums font-semibold" style={{ color: 'var(--text-2)' }}>
            {eta}
          </span>
          <span className="sr-only">{forecast.basis}</span>
        </div>
      )}
    </section>
  );
}
