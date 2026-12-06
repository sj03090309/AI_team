import { useState, type CSSProperties } from 'react';
import type { Run, Task } from '@aiteam/shared';
import { headline } from '../../../format';
import { folderName, taskStatusView } from '../../journey/journeyModel';
import { PrecheckNotice } from '../../taskQueue/PrecheckNotice';
import { ENGINE_LABEL, STATUS_TOKEN } from '../../taskQueue/taskQueueModel';
import { ACTION_COPY } from './actionCopy';
import { ActionButton } from './ActionButton';
import { ActionMenu, type MenuItem } from './ActionMenu';
import { Elapsed } from './Elapsed';
import { EditPrompt } from './EditPrompt';
import { isolatedChipTitle, type ActionPlan, type PrInfo, type TaskAction } from './taskDetailModel';
import type { TaskActionsController } from './useTaskActions';

/**
 * The facts line. Each `.fact` carries its own dot in the 12px gap to its left, so
 * an item that renders nothing (the clock before the run loads) leaves no stray dot.
 * The row is pulled 12px left inside a clipping box: when a fact wraps onto a new
 * line its dot lands outside the box and disappears instead of leading the line.
 */
const FACTS_BOX = 'mt-2 overflow-x-clip';
const FACTS =
  "-ml-3 flex flex-wrap items-center gap-y-2 text-[13px] [&>*]:ml-3 [&>.fact]:relative [&>.fact]:before:absolute [&>.fact]:before:-left-2 [&>.fact]:before:text-[color:var(--text-4)] [&>.fact]:before:content-['·']";

/**
 * The top of the pane: what the task is called, a line of facts about it, and
 * the buttons that apply to its state — one or two out front, the rest behind
 * 더 보기. Messages from those buttons ("받아들였어요", an error) sit right
 * under it, where the eye already is.
 */
export function TaskHeader({
  task,
  run,
  pr,
  plan,
  ctl,
  landedLocally = false,
  isolationNote = null,
  onDeleteWorkspace,
}: {
  task: Task;
  run: Run | undefined;
  pr: PrInfo | null;
  plan: ActionPlan;
  ctl: TaskActionsController;
  /** M59-E: brought into the owner's folder with 내 폴더에 반영 (no PR). */
  landedLocally?: boolean;
  /** M59-E: why it works in its own workspace, and that the folder is untouched until it lands. */
  isolationNote?: string | null;
  onDeleteWorkspace: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const title = task.title || headline(task.prompt, 120) || '이름 없는 작업';
  const status = taskStatusView(task);
  const token = STATUS_TOKEN[task.status];
  const looksLive = task.status === 'running';

  const menu: MenuItem[] = plan.more.map((action) => ({
    id: action,
    label: ACTION_COPY[action].label,
    hint: ACTION_COPY[action].hint,
    danger: action === 'deleteWorkspace',
    onSelect: () => select(action),
  }));

  function select(action: TaskAction) {
    if (action === 'edit') {
      ctl.clearMessages();
      setEditing(true);
    } else if (action === 'deleteWorkspace') {
      onDeleteWorkspace();
    } else {
      void ctl.perform(action);
    }
  }

  return (
    <header className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
        <div className="min-w-0 flex-1 basis-[320px]">
          <h1
            className="line-clamp-2 break-words text-[24px] font-bold leading-[1.3]"
            style={{ color: 'var(--text-1)' }}
            title={task.prompt}
          >
            {title}
          </h1>

          <div className={FACTS_BOX}>
            <div className={FACTS} style={{ color: 'var(--text-3)' }}>
              <span className="chip" style={{ '--chip-fg': token.fg, '--chip-bg': token.bg } as CSSProperties}>
                <span aria-hidden="true" className={looksLive ? 'animate-pulse' : ''}>
                  {status.glyph}
                </span>
                {status.label}
              </span>
              <span className="fact">
                <span className="block max-w-[240px] truncate" title={task.workspacePath}>
                  {folderName(task.workspacePath)}
                </span>
              </span>
              <span className="fact" title={ENGINE_LABEL[task.engine]}>
                {task.engine === 'codex' ? 'Codex' : 'Claude'}
              </span>
              <Elapsed task={task} run={run} />
              {task.isolated && (
                <span className="chip" title={isolatedChipTitle(task.isolatedReason ?? null)}>
                  따로 작업 공간
                </span>
              )}
              {landedLocally && (
                <span
                  className="chip"
                  title="따로 작업 공간에서 만든 결과를 내 폴더에 합쳤어요."
                  style={{ '--chip-fg': 'var(--ok)', '--chip-bg': 'var(--ok-dim)' } as CSSProperties}
                >
                  내 폴더에 반영됨
                </span>
              )}
              {task.planFirst && (
                <span className="chip" title="코드를 쓰기 전에 기획자의 계획을 먼저 확인받는 작업이에요.">
                  계획 먼저 확인
                </span>
              )}
              {task.solo && (
                <span className="chip" title="담당 한 명만 바로 일해요. 기획·테스트·검토는 건너뛰어요.">
                  혼자 빠르게
                </span>
              )}
              {pr?.url && (
                <a
                  href={pr.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-[32px] items-center gap-1 underline underline-offset-2 focus-visible:outline-offset-[-2px]"
                  style={{ color: 'var(--jarvis)' }}
                >
                  {pr.number ? `PR #${pr.number}` : 'PR 보기'}
                  {pr.mergedAt ? ' · 반영됨' : ''}
                  <span aria-hidden="true">↗</span>
                  <span className="sr-only">(새 창에서 열려요)</span>
                </a>
              )}
            </div>
          </div>
        </div>

        {(plan.visible.length > 0 || menu.length > 0) && (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {plan.visible.map((action, i) => (
              <ActionButton
                key={action}
                action={action}
                ctl={ctl}
                look={i === 0 && action === 'retry' && task.status === 'cancelled' ? 'primary' : 'ghost'}
              />
            ))}
            {menu.length > 0 && <ActionMenu label="더 보기" items={menu} />}
          </div>
        )}
      </div>

      {isolationNote && (
        <p className="break-words text-[13.5px] leading-relaxed" style={{ color: 'var(--text-2)' }}>
          {isolationNote}
        </p>
      )}

      {/* What was flagged when it was handed over (M59) — for a scheduled task,
          the only place the owner hears about it. */}
      {task.precheck && task.precheck.length > 0 && <PrecheckNotice warnings={task.precheck} mode="record" />}

      {editing && (
        <EditPrompt
          initial={task.prompt}
          busy={ctl.busy === 'edit'}
          onSave={async (text) => {
            if (await ctl.saveEdit(text)) setEditing(false);
          }}
          onCancel={() => setEditing(false)}
        />
      )}

      <div aria-live="polite" className="empty:hidden">
        {ctl.error && (
          <p
            className="break-words p-3 text-[14px] leading-relaxed"
            style={{
              borderRadius: 'var(--r-md)',
              background: 'var(--danger-dim)',
              border: '1px solid color-mix(in srgb, var(--danger) 35%, transparent)',
              color: 'var(--text-1)',
            }}
            role="alert"
          >
            <span aria-hidden="true" className="mr-2 font-bold" style={{ color: 'var(--danger)' }}>
              ✕
            </span>
            {ctl.error}
          </p>
        )}
        {ctl.notice && !ctl.error && (
          <p
            className="anim-rise break-words p-3 text-[14px] leading-relaxed"
            style={{ borderRadius: 'var(--r-md)', background: 'var(--ok-dim)', color: 'var(--ok)' }}
            role="status"
          >
            <span aria-hidden="true" className="mr-2 font-bold">
              ✓
            </span>
            {ctl.notice}
          </p>
        )}
      </div>
    </header>
  );
}
