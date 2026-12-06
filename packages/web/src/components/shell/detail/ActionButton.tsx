import type { CSSProperties } from 'react';
import { ACTION_COPY } from './actionCopy';
import type { TaskAction } from './taskDetailModel';
import type { TaskActionsController } from './useTaskActions';

export type ActionLook = 'primary' | 'ghost';

/**
 * One task button, worded and wired the same wherever it appears (header or
 * 내 차례 card). While any request is running all of them wait — and the one
 * that is running says so.
 */
export function ActionButton({
  action,
  ctl,
  look = 'ghost',
  style,
}: {
  action: TaskAction;
  ctl: TaskActionsController;
  look?: ActionLook;
  style?: CSSProperties;
}) {
  const copy = ACTION_COPY[action];
  const working = ctl.busy === action || (action === 'cancel' && ctl.cancelPending);
  return (
    <button
      type="button"
      className={look === 'primary' ? 'btn-primary' : 'btn-ghost min-h-[40px]'}
      style={style}
      onClick={() => void ctl.perform(action)}
      disabled={ctl.busy !== null || (action === 'cancel' && ctl.cancelPending)}
      title={copy.hint}
    >
      {working ? copy.busyLabel : copy.label}
    </button>
  );
}
