import type { PresetSummary } from '../../api/client';
import { PRESET_KO } from './taskQueueModel';

/** The 더보기 panel: task name, which team takes it, and "do this first". */
export function TaskOptions({
  title,
  setTitle,
  preset,
  setPreset,
  presets,
  urgent,
  setUrgent,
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
  submitting: boolean;
}) {
  return (
    <div
      className="anim-rise flex flex-col gap-3 p-4"
      style={{
        borderRadius: 'var(--r-md)',
        border: '1px solid var(--line)',
        background: 'rgba(255,255,255,0.022)',
      }}
    >
      <div className="flex flex-wrap items-center gap-2.5">
        <label
          className="w-full shrink-0 text-[12.5px] sm:w-28"
          style={{ color: 'var(--text-3)' }}
          htmlFor="task-title"
        >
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
        <label
          className="w-full shrink-0 text-[12.5px] sm:w-28"
          style={{ color: 'var(--text-3)' }}
          htmlFor="preset-select"
        >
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

      <label
        className="flex cursor-pointer items-center gap-2.5 text-[12.5px]"
        style={{ color: 'var(--text-2)' }}
      >
        <input
          type="checkbox"
          className="h-4 w-4 shrink-0 rounded"
          style={{ accentColor: 'var(--accent)' }}
          checked={urgent}
          onChange={(e) => setUrgent(e.target.checked)}
          disabled={submitting}
        />
        기다리는 일보다 이걸 먼저 해주세요
      </label>
    </div>
  );
}
