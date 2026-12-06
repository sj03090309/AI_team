import { useEffect, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import type { UsageYieldSettings } from '@aiteam/shared';
import { getUsageYield } from '../../../api/client';
import { useRunStore } from '../../../store/runStore';
import { useNow } from '../../../useNow';
import { etaLabel } from '../../term/statusModel';
import { useForecast } from '../../term/useForecast';
import { claudeUsage, codexUsage } from './usageModel';
import { UsageYieldDialog } from './UsageYieldDialog';
import { yieldBadge, yieldSummary } from './usageYieldModel';

/** The "쉬는 중" tag: warm, with the word — colour is never the only signal. */
const RESTING_CHIP = { '--chip-fg': 'var(--warn)', '--chip-bg': 'var(--warn-dim)' } as CSSProperties;
/** The "양보 중" tag (M59): calm — nothing is wrong, the owner asked for this. */
const YIELDING_CHIP = { '--chip-fg': 'var(--accent-hi)', '--chip-bg': 'var(--accent-dim)' } as CSSProperties;

/**
 * One card for how much of the usage allowance is left to the team — what the
 * old status line and status bar each said in part. Who is working on what is
 * not repeated here; the right column has it.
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

  return (
    <section
      aria-label="사용량"
      className="flex flex-col gap-2 p-3"
      style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface-2)', border: '1px solid var(--line)' }}
    >
      {claude.kind === 'loading' ? (
        <div className="flex flex-col gap-2" aria-hidden="true">
          <div className="skeleton h-[16px] w-1/2" />
          <div className="skeleton h-[6px]" />
          <div className="skeleton h-[16px]" />
        </div>
      ) : (
        <div className="flex flex-col gap-2" title={claude.title}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-semibold" style={{ color: 'var(--text-1)' }}>
              Claude
            </span>
            {resting && (
              <span className="chip" style={RESTING_CHIP}>
                쉬는 중
              </span>
            )}
            {yielding && (
              <span className="chip" style={YIELDING_CHIP}>
                양보 중
              </span>
            )}
          </div>
          {claude.kind !== 'unknown' && (
            <div
              role="progressbar"
              aria-label="Claude 사용 시간 중 지난 시간"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(claude.frac * 100)}
              className="h-[6px] overflow-hidden"
              style={{ borderRadius: 3, background: 'var(--surface-3)' }}
            >
              <div
                className="h-full"
                style={{
                  width: `${Math.round(claude.frac * 100)}%`,
                  borderRadius: 3,
                  background: resting ? 'var(--warn)' : 'var(--accent)',
                  transition: 'width var(--dur-slow) var(--ease)',
                }}
              />
            </div>
          )}
          <p className="break-words text-[13px] leading-snug" style={{ color: resting ? 'var(--warn)' : 'var(--text-2)' }}>
            {claude.text}
          </p>
          {claude.usageLine && (
            <p className="nums break-words text-[13px] leading-snug" style={{ color: 'var(--text-2)' }}>
              {claude.usageLine}
            </p>
          )}
          <button
            type="button"
            className="flex flex-wrap items-baseline gap-x-1.5 text-left text-[12.5px] underline-offset-2 hover:underline"
            style={{ color: 'var(--text-3)' }}
            onClick={() => setYieldOpen(true)}
            aria-haspopup="dialog"
            title={yieldSettings ? `내 몫 남기기: ${yieldSummary(yieldSettings)}` : '내 몫 남기기'}
          >
            <span style={{ color: 'var(--text-2)' }}>내 몫 남기기</span>
            {yieldSettings && <span>· {yieldBadge(yieldSettings)}</span>}
          </button>
        </div>
      )}

      {/* On <body>: the left column can be a sliding drawer, which would trap a fixed dialog inside it. */}
      {yieldOpen &&
        createPortal(<UsageYieldDialog onClose={() => setYieldOpen(false)} onSaved={setYieldSettings} />, document.body)}

      {codex && (
        // Wraps under the name when the words do not fit beside it, instead of breaking mid-phrase.
        <div
          className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 pt-2"
          style={{ borderTop: '1px solid var(--line)' }}
          title="Codex(ChatGPT 구독) 사용 창 — Claude와 따로 채워져요"
        >
          <span className="text-[13px] font-semibold" style={{ color: 'var(--text-1)' }}>
            Codex
          </span>
          <span className="nums break-words text-[13px]" style={{ color: codex.resting ? 'var(--warn)' : 'var(--text-2)' }}>
            {codex.text}
          </span>
        </div>
      )}

      {eta && forecast && (
        <div
          className="flex items-baseline justify-between gap-3 pt-2"
          style={{ borderTop: '1px solid var(--line)' }}
          title={forecast.basis}
        >
          <span className="text-[13px]" style={{ color: 'var(--text-3)' }}>
            할 일 끝 예상
          </span>
          <span className="nums text-[13px] font-semibold" style={{ color: 'var(--text-1)' }}>
            {eta}
          </span>
          <span className="sr-only">{forecast.basis}</span>
        </div>
      )}
    </section>
  );
}
