import { useEffect, useRef, useState } from 'react';
import { WEEKDAY_LABELS, WINDOW_END_HOLD_PCT, type UsageYieldRange, type UsageYieldSettings } from '@aiteam/shared';
import { getUsageYield, saveUsageYield } from '../../../api/client';
import {
  THRESHOLD_CHOICES,
  WEEK_ORDER,
  canAddRange,
  hasYieldErrors,
  isOvernight,
  newRange,
  sameYieldSettings,
  toggleDay,
  yieldFormErrors,
  type YieldFormErrors,
} from './usageYieldModel';

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href]';

/**
 * 내 몫 남기기 (M59): the owner's hours and threshold, opened from the usage
 * card. Same dialog manners as the folder settings: focus in and back out,
 * Esc closes, Tab stays inside, the main screen's keys don't fire.
 */
export function UsageYieldDialog({ onClose, onSaved }: { onClose: () => void; onSaved: (s: UsageYieldSettings) => void }) {
  const [saved, setSaved] = useState<UsageYieldSettings | null>(null);
  const [form, setForm] = useState<UsageYieldSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    let cancelled = false;
    getUsageYield().then(
      (s) => {
        if (cancelled) return;
        setSaved(s);
        setForm(s);
      },
      (err: unknown) => {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const root = dialogRef.current;
    root?.focus({ preventScroll: true });
    function onKey(e: KeyboardEvent) {
      e.stopPropagation();
      if (!root) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        closeRef.current();
        return;
      }
      if (e.key === 'Tab') {
        const items = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE));
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    }
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const errors: YieldFormErrors = form ? yieldFormErrors(form) : { range: {} };
  const invalid = hasYieldErrors(errors);
  const dirty = form != null && saved != null && !sameYieldSettings(form, saved);

  function edit(next: (f: UsageYieldSettings) => UsageYieldSettings) {
    setForm((f) => (f ? next(f) : f));
    setJustSaved(false);
    setSaveError(null);
  }

  function editRange(index: number, patch: Partial<UsageYieldRange>) {
    edit((f) => ({ ...f, ranges: f.ranges.map((r, i) => (i === index ? { ...r, ...patch } : r)) }));
  }

  async function save() {
    if (!form || invalid || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const next = await saveUsageYield(form);
      setSaved(next);
      setForm(next);
      setJustSaved(true);
      onSaved(next);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  // A threshold saved some other way (the API takes 10–95) still shows as itself.
  const thresholdChoices: number[] = [...THRESHOLD_CHOICES];
  if (form && !thresholdChoices.includes(form.thresholdPct)) thresholdChoices.push(form.thresholdPct);
  thresholdChoices.sort((a, b) => a - b);

  return (
    <div
      className="anim-backdrop fixed inset-0 z-50 flex items-start justify-center overflow-y-auto px-3 py-[6vh]"
      style={{ background: 'rgba(5, 8, 9, 0.66)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="usage-yield-title"
        tabIndex={-1}
        className="panel anim-rise flex w-full max-w-[560px] flex-col outline-none"
        style={{ boxShadow: 'var(--elev-2)' }}
      >
        <div className="flex items-start gap-3 px-4 py-3" style={{ borderBottom: '1px solid var(--line)' }}>
          <div className="min-w-0 flex-1">
            <h3 id="usage-yield-title" className="text-[14px] font-bold" style={{ color: 'var(--text-1)' }}>
              내 몫 남기기
            </h3>
            <p className="mt-0.5 text-[12.5px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
              내가 Claude를 쓰는 시간대에는 팀이 사용량을 다 쓰지 않게 기다려요.
            </p>
          </div>
          <button type="button" className="term-btn shrink-0" onClick={onClose}>
            <kbd className="kbd">esc</kbd> 닫기
          </button>
        </div>

        {loadError ? (
          <p className="px-4 py-6 text-[13px]" style={{ color: 'var(--danger)' }} role="alert">
            {loadError}
          </p>
        ) : !form ? (
          <p className="px-4 py-6 text-[13px]" style={{ color: 'var(--text-3)' }} role="status">
            불러오는 중이에요…
          </p>
        ) : (
          <form
            className="flex flex-col gap-4 px-4 py-4"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <label className="flex cursor-pointer items-center gap-2.5 text-[13px] font-bold" style={{ color: 'var(--text-1)' }}>
              <input
                type="checkbox"
                className="h-4 w-4 shrink-0 rounded"
                style={{ accentColor: 'var(--accent)' }}
                checked={form.enabled}
                onChange={(e) => edit((f) => ({ ...f, enabled: e.target.checked }))}
              />
              켜기
            </label>

            <div className="flex flex-wrap items-center gap-2 text-[13px]" style={{ color: 'var(--text-2)' }}>
              <label htmlFor="uy-threshold">아래 시간대에 사용 창을</label>
              <select
                id="uy-threshold"
                className="field w-auto py-1 text-[13px]"
                value={form.thresholdPct}
                onChange={(e) => edit((f) => ({ ...f, thresholdPct: Number(e.target.value) }))}
              >
                {thresholdChoices.map((pct) => (
                  <option key={pct} value={pct}>
                    {pct}%
                  </option>
                ))}
              </select>
              <span>이상 쓰면 새 단계를 시작하지 않고 기다려요.</span>
            </div>

            <fieldset className="flex flex-col gap-3">
              <legend className="mb-2 text-[13px] font-bold" style={{ color: 'var(--text-1)' }}>
                내 시간대
              </legend>
              {form.ranges.map((range, i) => (
                <RangeRow
                  key={i}
                  index={i}
                  range={range}
                  error={errors.range[i]}
                  onChange={(patch) => editRange(i, patch)}
                  onRemove={() => edit((f) => ({ ...f, ranges: f.ranges.filter((_, j) => j !== i) }))}
                />
              ))}
              {errors.ranges && (
                <p className="text-[12.5px]" style={{ color: 'var(--danger)' }} role="alert">
                  {errors.ranges}
                </p>
              )}
              {canAddRange(form) && (
                <button
                  type="button"
                  className="term-btn self-start"
                  onClick={() => edit((f) => ({ ...f, ranges: [...f.ranges, newRange()] }))}
                >
                  + 시간대 추가
                </button>
              )}
            </fieldset>

            <p
              className="px-3 py-2 text-[12.5px] leading-relaxed"
              style={{ borderRadius: 'var(--r-sm)', background: 'var(--surface-2)', color: 'var(--text-2)' }}
            >
              하던 단계는 끝까지 하고, 새 단계만 시간대가 끝나거나 사용량이 다시 채워지면 시작해요. 사용량은 Claude가 알려 줄
              때만 알 수 있어서, 모를 때는 기다리지 않아요. 이 설정과 상관없이, 5시간 창을 {WINDOW_END_HOLD_PCT}% 넘게 쓰면
              Opus로 하는 큰 구현 단계는 창이 다시 채워진 뒤에 시작해요.
            </p>

            {saveError && (
              <p className="text-[13px]" style={{ color: 'var(--danger)' }} role="alert">
                {saveError}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2">
              <span className="mr-auto text-[12.5px]" style={{ color: 'var(--ok)' }} role="status" aria-live="polite">
                {justSaved && !dirty ? '저장했어요. 다음 단계부터 적용돼요.' : ''}
              </span>
              <button type="button" className="term-btn" onClick={onClose}>
                닫기
              </button>
              <button type="submit" className="term-btn term-btn-primary" disabled={!dirty || invalid || saving}>
                {saving ? '저장 중…' : '저장'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

function RangeRow({
  index,
  range,
  error,
  onChange,
  onRemove,
}: {
  index: number;
  range: UsageYieldRange;
  error?: string;
  onChange: (patch: Partial<UsageYieldRange>) => void;
  onRemove: () => void;
}) {
  const n = index + 1;
  return (
    <div
      className="flex flex-col gap-2 p-3"
      style={{ borderRadius: 'var(--r-sm)', border: '1px solid var(--line)', background: 'var(--surface-1)' }}
    >
      <div className="flex flex-wrap gap-1" role="group" aria-label={`시간대 ${n} 요일`}>
        {WEEK_ORDER.map((day) => {
          const on = range.days.includes(day);
          return (
            <button
              key={day}
              type="button"
              aria-pressed={on}
              className="h-7 w-7 text-[12.5px] font-medium"
              style={{
                borderRadius: 'var(--r-sm)',
                border: `1px solid ${on ? 'var(--accent)' : 'var(--line)'}`,
                background: on ? 'var(--accent-dim)' : 'transparent',
                color: on ? 'var(--text-1)' : 'var(--text-3)',
              }}
              onClick={() => onChange({ days: toggleDay(range.days, day) })}
            >
              {WEEKDAY_LABELS[day]}
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-[13px]" style={{ color: 'var(--text-2)' }}>
        <input
          type="time"
          aria-label={`시간대 ${n} 시작`}
          className="field nums w-auto py-1 text-[13px]"
          value={range.start}
          onChange={(e) => onChange({ start: e.target.value })}
        />
        <span aria-hidden="true">–</span>
        <input
          type="time"
          aria-label={`시간대 ${n} 끝`}
          className="field nums w-auto py-1 text-[13px]"
          value={range.end}
          onChange={(e) => onChange({ end: e.target.value })}
        />
        {isOvernight(range) && <span style={{ color: 'var(--text-3)' }}>(다음 날)</span>}
        <button type="button" className="term-btn ml-auto" onClick={onRemove} aria-label={`시간대 ${n} 지우기`}>
          지우기
        </button>
      </div>
      {error && (
        <p className="text-[12.5px]" style={{ color: 'var(--danger)' }} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
