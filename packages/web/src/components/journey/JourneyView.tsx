import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { reasonForDisplay, type Run, type Task } from '@aiteam/shared';
import { getArtifacts, getRun, getStages } from '../../api/client';
import { headline } from '../../format';
import { useJourneyStore } from '../../store/journeyStore';
import { useRunStore } from '../../store/runStore';
import { useNow } from '../../useNow';
import { usePageVisible } from '../../usePageVisible';
import { ENGINE_LABEL, STATUS_TOKEN, STOPPED } from '../taskQueue/taskQueueModel';
import { ActivityLog } from './ActivityLog';
import { CodeReview } from './CodeReview';
import { folderName, formatDuration, isOngoing, spanLabel, taskStatusView, clockMinutes } from './journeyModel';
import { PlanApproval } from './PlanApproval';
import { RunConversation } from './RunConversation';
import { RunCaptures } from './RunCaptures';
import { StageTimeline } from './StageTimeline';
import { SteerPanel } from './SteerPanel';
import { useLoad } from './useLoad';

/** While a task is going, refetch this often in case a socket event was missed (no replay on reconnect). */
const SAFETY_REFRESH_MS = 20_000;

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * The journey of one task's run (M55): header, stages, plan approval, the live
 * activity log, steering and the team's conversation, over the main screen.
 * Mounted once by App; opens when useJourneyStore().openTaskId is set.
 */
export function JourneyView() {
  const openTaskId = useJourneyStore((s) => s.openTaskId);
  // Keyed so opening another task starts every section from scratch.
  return openTaskId ? <Journey key={openTaskId} taskId={openTaskId} /> : null;
}

/**
 * The modal shell: takes focus on open and gives it back on close, traps Tab,
 * closes on Esc, and keeps the main screen's single-key shortcuts (j/k/a/r…)
 * from firing underneath — they listen on window, and this stops keys at the
 * document first.
 */
function Frame({ labelledBy, onClose, children }: { labelledBy: string; onClose: () => void; children: ReactNode }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const root = rootRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    root?.focus({ preventScroll: true });

    function onKey(e: KeyboardEvent) {
      e.stopPropagation();
      if (!root) return;

      if (e.key === 'Escape') {
        const t = e.target;
        // In a text box Esc steps out of it first, like on the main screen; a second Esc closes.
        if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) {
          t.blur();
          root.focus({ preventScroll: true });
          return;
        }
        e.preventDefault();
        closeRef.current();
        return;
      }

      if (e.key === 'Tab') {
        const items = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
          (el) => el.offsetParent !== null || el === document.activeElement,
        );
        if (items.length === 0) {
          e.preventDefault();
          return;
        }
        const first = items[0];
        const last = items[items.length - 1];
        const active = document.activeElement;
        if (!root.contains(active) || (e.shiftKey && (active === first || active === root))) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    }

    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  return (
    <div
      ref={rootRef}
      className="anim-backdrop fixed inset-0 z-40 flex flex-col outline-none"
      style={{ background: 'var(--bg)' }}
      role="dialog"
      aria-modal="true"
      aria-labelledby={labelledBy}
      tabIndex={-1}
    >
      {children}
    </div>
  );
}

function BackButton({ onClose }: { onClose: () => void }) {
  return (
    <button type="button" className="term-btn shrink-0" style={{ minHeight: 40 }} onClick={onClose}>
      <span aria-hidden="true">←</span> 목록
      <kbd className="kbd hidden sm:inline-flex" aria-hidden="true">
        esc
      </kbd>
    </button>
  );
}

function Journey({ taskId }: { taskId: string }) {
  const close = useJourneyStore((s) => s.close);
  const watchRun = useJourneyStore((s) => s.watchRun);
  const refreshTick = useJourneyStore((s) => s.refreshTick);
  const task = useRunStore((s) => s.tasks.find((t) => t.id === taskId));
  const hydrated = useRunStore((s) => s.hydrated);
  const visible = usePageVisible();

  const runId = task?.runId ?? null;
  const ongoing = task ? isOngoing(task.status) : false;

  // Backstop for a socket event that never arrived.
  const [pollTick, setPollTick] = useState(0);
  useEffect(() => {
    if (!ongoing || !visible) return;
    const id = setInterval(() => setPollTick((n) => n + 1), SAFETY_REFRESH_MS);
    return () => clearInterval(id);
  }, [ongoing, visible]);
  const tick = refreshTick + pollTick;

  // Tell the store which run's live lines are worth keeping.
  useEffect(() => {
    watchRun(runId);
  }, [runId, watchRun]);

  const [run] = useLoad(runId ? () => getRun(runId) : null, runId ?? '', tick);
  const [stages, reloadStages] = useLoad(runId ? () => getStages(runId) : null, runId ?? '', tick);
  const [artifacts, reloadArtifacts] = useLoad(runId ? () => getArtifacts(runId) : null, runId ?? '', tick);

  if (!task) {
    return (
      <Frame labelledBy="journey-title" onClose={close}>
        <header className="term-bar shrink-0">
          <div className="mx-auto flex max-w-[1280px] items-center gap-3 px-3 py-2">
            <BackButton onClose={close} />
            <h2 id="journey-title" className="text-[15px] font-bold" style={{ color: 'var(--text-1)' }}>
              작업 이야기
            </h2>
          </div>
        </header>
        <div className="mx-auto w-full max-w-[1280px] px-3 py-6">
          <p className="text-[13.5px] leading-relaxed" style={{ color: 'var(--text-2)' }} role={hydrated ? 'alert' : 'status'}>
            {hydrated
              ? '이 작업을 찾지 못했어요. 이미 지워졌거나 목록이 바뀐 것 같아요. 목록으로 돌아가서 다시 골라 주세요.'
              : '작업 목록을 불러오는 중이에요.'}
          </p>
        </div>
      </Frame>
    );
  }

  const runData = run.status === 'ready' ? run.data : undefined;
  const title = task.title || headline(task.prompt, 120) || '이름 없는 작업';
  const status = taskStatusView(task);
  const token = STATUS_TOKEN[task.status];
  const waitingForPlan = task.holdReason === 'plan-approval';
  const stopReason = !waitingForPlan && STOPPED.has(task.status) ? reasonForDisplay(runData?.lastPauseReason) : '';

  return (
    <Frame labelledBy="journey-title" onClose={close}>
      <header className="term-bar shrink-0">
        <div className="mx-auto flex max-w-[1280px] flex-col gap-2 px-3 py-2">
          <div className="flex items-start gap-3">
            <BackButton onClose={close} />
            <div className="min-w-0 flex-1">
              <h2
                id="journey-title"
                className="line-clamp-2 break-words text-[15px] font-bold leading-snug"
                style={{ color: 'var(--text-1)' }}
                title={task.prompt}
              >
                {title}
              </h2>
              <p className="mt-0.5 truncate text-[12.5px]" style={{ color: 'var(--text-3)' }} title={task.workspacePath}>
                폴더 · {folderName(task.workspacePath)}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span
              className="chip"
              style={{ '--chip-fg': token.fg, '--chip-bg': token.bg } as CSSProperties}
            >
              <span aria-hidden="true" className={task.status === 'running' ? 'animate-pulse' : ''}>
                {status.glyph}
              </span>
              {status.label}
            </span>
            <span className="chip" title={ENGINE_LABEL[task.engine]}>
              {task.engine === 'codex' ? 'Codex' : 'Claude'}
            </span>
            {task.isolated && (
              <span
                className="chip"
                title="같은 폴더에서 도는 다른 작업과 겹치지 않도록, 따로 떼어 둔 작업 공간에서 일해요."
              >
                따로 작업 공간
              </span>
            )}
            {task.planFirst && (
              <span className="chip" title="코드를 쓰기 전에 기획자의 계획을 먼저 확인받는 작업이에요.">
                계획 먼저 확인
              </span>
            )}
            <Elapsed task={task} run={runData} />
            {runData?.prUrl && /^https?:\/\//.test(runData.prUrl) && (
              <a
                href={runData.prUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-[40px] items-center gap-1 text-[12.5px] underline underline-offset-2"
                style={{ color: 'var(--jarvis)' }}
              >
                {runData.prNumber ? `PR #${runData.prNumber}` : 'PR 보기'}
                {runData.prMergedAt ? ' · 반영됨' : ''}
                <span aria-hidden="true">↗</span>
                <span className="sr-only">(새 창에서 열려요)</span>
              </a>
            )}
          </div>

          {stopReason && (
            <p
              className="line-clamp-2 break-words text-[12.5px] leading-snug"
              style={{ color: 'var(--warn)' }}
              title={runData?.lastPauseReason ?? undefined}
            >
              <span aria-hidden="true" className="mr-1.5 font-bold">
                !
              </span>
              {stopReason}
            </p>
          )}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[1280px] flex-col gap-3 px-3 py-3 pb-10">
          {waitingForPlan && <PlanApproval task={task} artifacts={artifacts} reloadArtifacts={reloadArtifacts} />}
          <RunCaptures runId={runId} ongoing={ongoing} tick={tick} />

          <div className="grid items-start gap-3 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
            <div className="flex min-w-0 flex-col gap-3">
              <StageTimeline task={task} runId={runId} load={stages} reload={reloadStages} />
              <SteerPanel task={task} runId={runId} tick={tick} stages={stages} />
            </div>
            <div className="flex min-w-0 flex-col gap-3">
              <ActivityLog runId={runId} task={task} tick={tick} />
              <RunConversation runId={runId} artifacts={artifacts} reload={reloadArtifacts} />
            </div>
          </div>

          <CodeReview task={task} artifacts={artifacts} />
        </div>
      </div>
    </Frame>
  );
}

/** When it started and how long it took — or how long it has been going. */
function Elapsed({ task, run }: { task: Task; run: Run | undefined }) {
  if (!task.runId) {
    return (
      <span className="text-[12.5px]" style={{ color: 'var(--text-3)' }}>
        아직 시작 전
      </span>
    );
  }
  if (!run) return null;
  if (task.status === 'running') return <RunningFor since={run.createdAt} />;
  if (task.status === 'paused' || task.status === 'pending') {
    return (
      <span className="nums text-[12.5px]" style={{ color: 'var(--text-3)' }}>
        {clockMinutes(run.createdAt)}에 시작
      </span>
    );
  }
  return (
    <span className="nums text-[12.5px]" style={{ color: 'var(--text-3)' }}>
      {spanLabel(run.createdAt, run.updatedAt, false)}
    </span>
  );
}

/** Its own component so the once-a-second clock re-renders one span, not the whole page. */
function RunningFor({ since }: { since: string }) {
  const now = useNow(1000);
  const started = Date.parse(since);
  return (
    <span className="nums text-[12.5px]" style={{ color: 'var(--text-3)' }}>
      {spanLabel(since, null, true)}
      {Number.isNaN(started) ? '' : ` (${formatDuration(now - started)}째)`}
    </span>
  );
}
