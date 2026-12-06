import type { PrecheckWarning } from '@aiteam/shared';

/**
 * What the submit-time check found the team cannot do (M59). Never blocks:
 * on the new-task card it asks ("그래도 맡길까요?") and the button underneath
 * says 그래도 맡기기; on a task's page it is the record of what was flagged
 * when the task was handed over — the only place a scheduled task's warning
 * shows, since nobody was there to read it at the time.
 */
export function PrecheckNotice({
  warnings,
  mode,
}: {
  warnings: readonly PrecheckWarning[];
  /** 'ask' on the card before handing over; 'record' on a task already queued. */
  mode: 'ask' | 'record';
}) {
  if (warnings.length === 0) return null;
  return (
    <div
      className="flex flex-col gap-2 p-3 text-[14px] leading-relaxed"
      style={{
        borderRadius: 'var(--r-md)',
        background: 'var(--warn-surface)',
        border: '1px solid var(--warn-line)',
        color: 'var(--text-1)',
      }}
      role={mode === 'ask' ? 'alert' : undefined}
    >
      <p className="font-semibold" style={{ color: 'var(--warn)' }}>
        {mode === 'ask' ? '이건 팀이 못 해요' : '맡길 때 미리 본 점검: 팀이 못 하는 부분이 있어요'}
      </p>
      <ul className="flex flex-col gap-1.5">
        {warnings.map((w, i) => (
          <li key={`${w.code}-${i}`} className="flex min-w-0 items-start gap-2">
            <span aria-hidden="true" style={{ color: 'var(--warn)' }}>
              !
            </span>
            <span className="min-w-0 break-words">{w.message}</span>
          </li>
        ))}
      </ul>
      {mode === 'ask' && (
        <p className="text-[13px]" style={{ color: 'var(--text-2)' }}>
          맡기면 할 수 있는 데까지만 해요. 그래도 맡길까요?
        </p>
      )}
    </div>
  );
}
