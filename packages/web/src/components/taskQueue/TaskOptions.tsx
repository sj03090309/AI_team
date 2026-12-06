import { useId, type ReactNode } from 'react';
import type { PresetSummary } from '../../api/client';
import { ISOLATED_HINT, ISOLATED_LABEL, PRESET_KO, planFirstHint, soloHint } from './taskQueueModel';

/**
 * 혼자 빠르게 (M59), next to the "who will work on this" line: one engineer
 * and nothing else. Only reshapes the automatic team, so it is off and says
 * why when a team was picked by name.
 */
export function SoloToggle({
  solo,
  setSolo,
  preset,
  disabled,
}: {
  solo: boolean;
  setSolo: (solo: boolean) => void;
  /** The effective preset ('auto' when none was picked). */
  preset: string;
  disabled: boolean;
}) {
  const usable = preset === 'auto';
  return (
    <label
      className="chip min-h-[32px] shrink-0 cursor-pointer gap-2 text-[13px]"
      style={{ color: 'var(--text-2)', opacity: usable ? 1 : 0.6 }}
      title={soloHint(preset)}
    >
      <input
        type="checkbox"
        className="h-4 w-4 shrink-0 rounded"
        style={{ accentColor: 'var(--accent-fill)' }}
        checked={solo && usable}
        onChange={(e) => setSolo(e.target.checked)}
        disabled={disabled || !usable}
        aria-describedby="solo-toggle-hint"
      />
      혼자 빠르게
      <span id="solo-toggle-hint" className="sr-only">
        {soloHint(preset)}
      </span>
    </label>
  );
}

/**
 * The options shown on the new-task card, as one row of chips: plan first
 * (M55), own workspace (M55), and 혼자 빠르게 passed in beside them.
 */
export function TaskOptions({
  planFirst,
  setPlanFirst,
  solo = false,
  isolated,
  setIsolated,
  submitting,
  children,
}: {
  planFirst: boolean;
  setPlanFirst: (planFirst: boolean) => void;
  /** 혼자 빠르게 is on — 계획 먼저 then means "plan, then one engineer" and says so (M59). */
  solo?: boolean;
  isolated: boolean;
  setIsolated: (isolated: boolean) => void;
  submitting: boolean;
  /** Drawn in the same row of chips — 혼자 빠르게. */
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <OptionChip
        checked={planFirst}
        onChange={setPlanFirst}
        disabled={submitting}
        label="계획 먼저"
        hint={planFirstHint(solo)}
      />
      <OptionChip
        checked={isolated}
        onChange={setIsolated}
        disabled={submitting}
        label="따로 작업"
        hint={`${ISOLATED_LABEL} — ${ISOLATED_HINT}`}
      />
      {children}
    </div>
  );
}

/**
 * Behind 자세한 설정: the task's name, which team takes it, going first, and
 * one task per line. Rarely touched, so folded away until asked for.
 */
export function AdvancedOptions({
  title,
  setTitle,
  preset,
  setPreset,
  presets,
  urgent,
  setUrgent,
  splitLines,
  setSplitLines,
  submitting,
}: {
  title: string;
  setTitle: (title: string) => void;
  /** The effective preset ('auto' when none was picked). */
  preset: string;
  setPreset: (preset: string) => void;
  presets: PresetSummary[];
  urgent: boolean;
  setUrgent: (urgent: boolean) => void;
  splitLines: boolean;
  setSplitLines: (splitLines: boolean) => void;
  submitting: boolean;
}) {
  return (
    <div
      id="task-composer-advanced"
      className="anim-rise flex flex-col gap-3 p-4"
      style={{ borderRadius: 'var(--r-md)', border: '1px solid var(--line)', background: 'var(--surface-1)' }}
    >
      <div className="flex flex-wrap items-center gap-2.5">
        <label className="w-full shrink-0 text-[13px] sm:w-28" style={{ color: 'var(--text-3)' }} htmlFor="task-title">
          일 이름
        </label>
        <input
          id="task-title"
          className="field min-w-[180px] flex-1"
          placeholder="안 적으면 내용 앞부분을 이름으로 써요"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          disabled={submitting}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2.5">
        <label className="w-full shrink-0 text-[13px] sm:w-28" style={{ color: 'var(--text-3)' }} htmlFor="preset-select">
          누가 맡을까요
        </label>
        <select
          id="preset-select"
          className="field min-w-[180px] flex-1"
          value={preset}
          onChange={(e) => setPreset(e.target.value)}
          disabled={submitting}
        >
          <option value="auto">{PRESET_KO.auto.label}</option>
          {presets.map((p) => (
            <option key={p.name} value={p.name}>
              {PRESET_KO[p.name]?.label ?? p.name}
            </option>
          ))}
        </select>
      </div>

      <Switch
        checked={urgent}
        onChange={setUrgent}
        disabled={submitting}
        label="기다리는 일보다 이걸 먼저 해주세요"
      />
      <Switch
        checked={splitLines}
        onChange={setSplitLines}
        disabled={submitting}
        label="한 줄에 하나씩 따로 맡기기"
        hint="여러 줄을 적으면 줄마다 하나의 일로 나눠요. 줄바꿈은 Shift + Enter."
      />
    </div>
  );
}

/** A checkbox as a small chip: the short name on it, what it does in the tooltip (and read out). */
function OptionChip({
  checked,
  onChange,
  disabled,
  label,
  hint,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled: boolean;
  label: string;
  hint: string;
}) {
  const hintId = useId();
  return (
    <label className="chip min-h-[32px] shrink-0 cursor-pointer gap-2 text-[13px]" style={{ color: 'var(--text-2)' }} title={hint}>
      <input
        type="checkbox"
        className="h-4 w-4 shrink-0 rounded"
        style={{ accentColor: 'var(--accent-fill)' }}
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        disabled={disabled}
        aria-describedby={hintId}
      />
      {label}
      <span id={hintId} className="sr-only">
        {hint}
      </span>
    </label>
  );
}

/** A checkbox with its sentence, and an optional second line saying what it does. */
function Switch({
  checked,
  onChange,
  disabled,
  label,
  hint,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled: boolean;
  label: string;
  hint?: string;
}) {
  return (
    <label className="flex min-h-[32px] cursor-pointer items-start gap-3 text-[14px]" style={{ color: 'var(--text-2)' }}>
      <input
        type="checkbox"
        className="mt-[3px] h-4 w-4 shrink-0 rounded"
        style={{ accentColor: 'var(--accent-fill)' }}
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        disabled={disabled}
      />
      <span className="min-w-0">
        {label}
        {hint && (
          <span className="mt-0.5 block text-[13px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
            {hint}
          </span>
        )}
      </span>
    </label>
  );
}
