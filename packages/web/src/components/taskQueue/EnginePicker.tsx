import type { TaskEngine } from '@aiteam/shared';
import type { EngineStatus } from '../../api/client';
import { ENGINE_LABEL } from './taskQueueModel';

/** The compact picker's names; the long ones stay in each button's tooltip. */
const SHORT_LABEL: Record<TaskEngine, string> = { codex: 'Codex', claude: 'Claude' };

/**
 * "어떤 AI로 작업할까요?" — the Codex/Claude radio and its login status.
 * `compact` (the new-task card): the status is one line and a small button
 * instead of a boxed explanation — the card is already full of choices.
 */
export function EnginePicker({
  engine,
  pickEngine,
  engines,
  checkingEngine,
  engineError,
  recheck,
  submitting,
  compact = false,
}: {
  engine: TaskEngine;
  pickEngine: (next: TaskEngine) => void;
  engines: Record<TaskEngine, EngineStatus> | null;
  checkingEngine: boolean;
  engineError: string | null;
  recheck: () => void;
  submitting: boolean;
  compact?: boolean;
}) {
  const ready = !checkingEngine && !engineError && engines?.[engine]?.ready === true;
  const statusLine = checkingEngine
    ? '설치와 로그인 상태를 확인하고 있어요…'
    : engineError ??
      (engines?.[engine]?.ready
        ? '로그인 확인됨 · 이 AI로 맡길 수 있어요.'
        : engines?.[engine]?.reason ?? '연결 상태를 확인하지 못했어요. 다시 확인해 주세요.');

  return (
    <fieldset className="min-w-0" aria-describedby="task-engine-status">
      <legend className={compact ? 'sr-only' : 'h-label mb-2'}>어떤 AI로 작업할까요?</legend>
      <div className={compact ? 'tabs flex-row' : 'tabs flex-col sm:flex-row'} role="radiogroup" aria-label="작업할 AI">
        {(['codex', 'claude'] as const).map((e) => (
          <button
            key={e}
            type="button"
            role="radio"
            className={compact ? 'tab min-h-9 px-3 text-[13px]' : 'tab min-h-11 whitespace-normal px-3 text-left text-[13px]'}
            aria-checked={engine === e}
            tabIndex={engine === e ? 0 : -1}
            aria-selected={engine === e}
            onClick={() => pickEngine(e)}
            onKeyDown={(event) => {
              if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
                event.preventDefault();
                pickEngine(e === 'codex' ? 'claude' : 'codex');
                const group = event.currentTarget.parentElement;
                const target = group?.querySelector<HTMLButtonElement>(`[data-engine="${e === 'codex' ? 'claude' : 'codex'}"]`);
                target?.focus();
              }
            }}
            data-engine={e}
            disabled={submitting}
            title={e === 'codex' ? '현재 ChatGPT 구독의 Codex CLI로 작업해요.' : '현재 Claude 로그인의 Claude Code로 작업해요.'}
          >
            {compact ? (
              <>
                {SHORT_LABEL[e]}
                {engine === e && ready && (
                  <span aria-hidden="true" className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: 'var(--ok)' }} />
                )}
              </>
            ) : (
              <>
                <span aria-hidden="true">{engine === e ? '●' : '○'}</span>
                {ENGINE_LABEL[e]}
              </>
            )}
          </button>
        ))}
      </div>

      {compact ? (
        // Said only when there is something to do about it; a ready AI is the green dot.
        <div
          id="task-engine-status"
          className={ready ? 'sr-only' : 'mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] leading-relaxed'}
          role="status"
          aria-live="polite"
        >
          <span className="min-w-0 break-words" style={{ color: ready || checkingEngine ? 'var(--text-3)' : 'var(--warn)' }}>
            <span aria-hidden="true" className="mr-1.5 font-bold">
              {ready ? '✓' : checkingEngine ? '…' : '!'}
            </span>
            {statusLine}
          </span>
          {!ready && (
            <button
              type="button"
              className="btn-quiet min-h-[36px] shrink-0 underline underline-offset-2"
              onClick={recheck}
              disabled={checkingEngine || submitting}
            >
              {checkingEngine ? '확인 중…' : '다시 확인'}
            </button>
          )}
        </div>
      ) : (
        <div
          id="task-engine-status"
          className="mt-3 flex flex-col gap-2 p-3 text-[13px] leading-relaxed"
          style={{ borderRadius: 'var(--r-md)', border: '1px solid var(--line)', background: 'var(--surface-2)' }}
          role="status"
          aria-live="polite"
        >
          <p style={{ color: 'var(--text-2)' }}>
            현재 선택: <strong>{engine === 'codex' ? 'Codex · ChatGPT 로그인' : 'Claude Code · Claude 로그인'}</strong>
          </p>
          <p style={{ color: !checkingEngine && !engines?.[engine]?.ready ? 'var(--warn)' : 'var(--text-3)' }}>
            {checkingEngine
              ? '설치와 로그인 상태를 확인하고 있어요…'
              : engineError ?? (engines?.[engine]?.ready
                  ? '로그인 확인됨 · 이 AI로 새 할 일을 맡길 수 있어요.'
                  : engines?.[engine]?.reason ?? '연결 상태를 확인하지 못했어요. 다시 확인해 주세요.')}
          </p>
          {!checkingEngine && !engineError && !engines?.[engine]?.ready && (
            <p style={{ color: 'var(--text-3)' }}>
              {engine === 'codex' ? 'Codex의 설치와 ChatGPT 로그인을' : 'Claude Code의 설치와 Claude 로그인을'} 확인한 뒤, 아래 버튼으로 상태를 다시 확인해 주세요.
            </p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span style={{ color: 'var(--text-3)' }}>설치·로그인 상태 확인이며 실제 작업 테스트 결과는 아니에요.</span>
            <button
              type="button"
              className="btn-ghost shrink-0"
              onClick={recheck}
              disabled={checkingEngine || submitting}
            >
              {checkingEngine ? '확인 중…' : '로그인 상태 다시 확인'}
            </button>
          </div>
        </div>
      )}
    </fieldset>
  );
}
