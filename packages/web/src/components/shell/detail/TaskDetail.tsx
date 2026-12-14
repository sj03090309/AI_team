import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { reasonForDisplay, type Task } from '@aiteam/shared';
import {
  getArtifacts,
  getRun,
  getRunCaptures,
  getRunQuestions,
  getStages,
  getVerification,
} from '../../../api/client';
import { useJourneyStore } from '../../../store/journeyStore';
import { useRunStore } from '../../../store/runStore';
import { openPage } from '../../../store/shellStore';
import { RunConversation } from '../../journey/RunConversation';
import { CaptureGrid } from '../../journey/RunCaptures';
import { captureSlots } from '../../journey/captureModel';
import { isOngoing, pickPlanArtifact } from '../../journey/journeyModel';
import { reviewFilesOf } from '../../journey/reviewModel';
import { useLoad } from '../../journey/useLoad';
import { AttentionCard } from './AttentionCard';
import { CodeTab } from './CodeTab';
import { DetailTabs, panelId, tabId } from './DetailTabs';
import { LocalMergeDialog } from './LocalMergeDialog';
import { PlanTab } from './PlanTab';
import { ProgressTab } from './ProgressTab';
import { QuestionCard, RunQuestions } from './QuestionCard';
import { ReplyBar } from './ReplyBar';
import { StageStrip } from './StageStrip';
import { TaskAttachments } from './TaskAttachments';
import { TaskHeader } from './TaskHeader';
import {
  bannerFor,
  defaultTab,
  hasOpenPr,
  inputView,
  isolationNote,
  isWaitingForPlan,
  landingView,
  prOf,
  resolveTab,
  showsStopLine,
  taskActions,
  visibleTabs,
  type DetailTab,
} from './taskDetailModel';
import { usePlanDecision } from './usePlanDecision';
import { useFollowUp } from './useFollowUp';
import { useSteer } from './useSteer';
import { useTaskActions } from './useTaskActions';
import { useDetailRefresh } from './useDetailRefresh';
import { VerificationLine } from './VerificationLine';
import { hasVerification, verificationView } from './verificationModel';

/**
 * Split out of the main bundle: this dialog (plus the delete-info fetching it
 * pulls in) is only ever reached by deliberately choosing to destroy a
 * project, which most sessions never do.
 */
const DeleteWorkspaceDialog = lazy(() =>
  import('../../DeleteWorkspaceDialog').then((m) => ({ default: m.DeleteWorkspaceDialog })),
);

/** Padding of the pane's content, and the width text stops at. */
const PAD = 'px-8 pb-8 pt-7 max-sm:px-4 max-sm:pt-5';

/**
 * One task, in the main pane (M58): who it is, where it stands, what it is
 * waiting for, and the tabs behind it. The old full-screen "journey" turned
 * into a pane — no dialog, no focus trap, the list stays beside it.
 * Keyed by task id in MainPane, so choosing another task starts from scratch.
 */
export function TaskDetail({ taskId }: { taskId: string }) {
  const task = useRunStore((s) => s.tasks.find((t) => t.id === taskId));
  const hydrated = useRunStore((s) => s.hydrated);

  // A new task starts at the top. In the narrow one-column layout the pane is
  // part of the page, so bring it into view instead.
  useLayoutEffect(() => {
    const main = document.getElementById('main');
    if (!main) return;
    if (getComputedStyle(main).overflowY === 'visible') main.scrollIntoView({ block: 'start' });
    else main.scrollTop = 0;
  }, []);

  if (!task) return <Missing loading={!hydrated} />;
  return <Loaded task={task} />;
}

function Missing({ loading }: { loading: boolean }) {
  return (
    <div className={PAD}>
      <div className="flex max-w-[960px] flex-col items-start gap-3 break-keep" role={loading ? 'status' : 'alert'}>
        <h1 className="text-[24px] font-bold leading-[1.3]" style={{ color: 'var(--text-1)' }}>
          {loading ? '작업을 불러오는 중이에요' : '이 작업을 찾지 못했어요'}
        </h1>
        {loading ? (
          <div className="skeleton h-5 w-2/3" aria-hidden="true" />
        ) : (
          <>
            <p className="text-[14px] leading-relaxed" style={{ color: 'var(--text-2)' }}>
              이미 지워졌거나 목록이 바뀐 것 같아요. 왼쪽 목록에서 다른 작업을 고르거나, 새 작업을 맡겨 주세요.
            </p>
            <button type="button" className="btn-primary" onClick={() => openPage('new')}>
              새 작업 맡기기
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function Loaded({ task }: { task: Task }) {
  const watchRun = useJourneyStore((s) => s.watchRun);
  const loadTasks = useRunStore((s) => s.loadTasks);
  const brief = useRunStore((s) => (task.runId ? s.runBriefs[task.runId] : undefined));
  /** Newest in its folder: the only finished task that can be built on. */
  const isLatest = useRunStore(
    (s) => !s.tasks.some((t) => t.workspacePath === task.workspacePath && t.position > task.position),
  );

  const runId = task.runId;
  const ongoing = isOngoing(task.status);

  // This task's own socket news, a backstop poll, and a catch-up on return (M60).
  const tick = useDetailRefresh(task.id, runId, ongoing);

  // Tell the store which run's live lines are worth keeping.
  useEffect(() => {
    watchRun(runId);
  }, [runId, watchRun]);

  const [run] = useLoad(runId ? () => getRun(runId) : null, runId ?? '', tick);
  const [stages, reloadStages] = useLoad(runId ? () => getStages(runId) : null, runId ?? '', tick);
  const [artifacts, reloadArtifacts] = useLoad(runId ? () => getArtifacts(runId) : null, runId ?? '', tick);
  const [captures] = useLoad(runId ? () => getRunCaptures(runId) : null, runId ?? '', tick);
  // M59: what the team asked in this run (the 가정 list), and what it is waiting on right now.
  const [askedSoFar] = useLoad(runId ? () => getRunQuestions(runId) : null, runId ?? '', tick);
  // M62: what was checked before it was called done. Keyed by status too, so a
  // record from before a retry is never shown for the new result.
  const [checked] = useLoad(
    runId && hasVerification(task.status) ? () => getVerification(runId) : null,
    `${runId}:${task.status}`,
    tick,
  );
  const verification = verificationView(checked.status === 'ready' ? checked.data : null, task.status);
  const allOpenQuestions = useRunStore((s) => s.questions);
  const openQuestions = useMemo(
    () => (runId ? allOpenQuestions.filter((q) => q.runId === runId) : []),
    [allOpenQuestions, runId],
  );

  const runData = run.status === 'ready' ? run.data : undefined;
  const pr = prOf(brief, runData);
  const openPr = hasOpenPr(pr);
  // M59-E: where a separate workspace's result stands against the owner's folder.
  const landingRun = brief ?? runData;
  const allTasks = useRunStore((s) => s.tasks);
  const landing = useMemo(() => landingView(task, landingRun, allTasks), [task, landingRun, allTasks]);
  const banner = bannerFor(task, openPr || landing.localPending);
  const actions = taskActions(task, { hasOpenPr: openPr, banner, localMerge: landing.localPending });
  const isolation = isolationNote(task, landing, pr);
  const reason = reasonForDisplay(brief ? brief.lastPauseReason : runData?.lastPauseReason);

  const ctl = useTaskActions(task);
  const steer = useSteer(runId, tick);
  const followUp = useFollowUp(task);
  const planArtifact = artifacts.status === 'ready' ? pickPlanArtifact(artifacts.data) : undefined;
  const decision = usePlanDecision(task, planArtifact);
  const waitingForPlan = isWaitingForPlan(task);

  const files = useMemo(() => (artifacts.status === 'ready' ? reviewFilesOf(artifacts.data) : []), [artifacts]);
  const slots = captureSlots(captures.status === 'ready' ? captures.data : undefined, ongoing);
  const tabs = visibleTabs(slots.length > 0);

  // The tab is the owner's choice per task; this component lives exactly as
  // long as the task is open, so plain state is enough. A tab is built the
  // first time it is opened and then only hidden, so a half-written comment or
  // an open file survives a trip to another tab.
  const [picked, setPicked] = useState<DetailTab>(() => defaultTab(task));
  const [visited, setVisited] = useState<ReadonlySet<DetailTab>>(() => new Set([defaultTab(task)]));
  const tab = resolveTab(tabs, picked);
  function select(next: DetailTab) {
    setPicked(next);
    setVisited((prev) => (prev.has(next) ? prev : new Set(prev).add(next)));
  }

  const [feedbackFocus, setFeedbackFocus] = useState(0);
  function writeFeedback() {
    select('plan');
    setFeedbackFocus((n) => n + 1);
  }

  const [deleteOpen, setDeleteOpen] = useState(false);

  const view = inputView(task, { isLatest });
  const stageList = stages.status === 'ready' ? stages.data : undefined;
  const lastNote = steer.notes[steer.notes.length - 1];
  const stopLine = showsStopLine(task, banner) ? reason : '';

  return (
    <div className="flex min-h-full flex-col break-keep">
      <div className={`flex flex-1 flex-col gap-6 ${PAD}`}>
        <div className="flex max-w-[960px] flex-col gap-6">
          <TaskHeader
            task={task}
            run={runData}
            pr={pr}
            plan={actions}
            ctl={ctl}
            landedLocally={landing.landedLocally}
            isolationNote={isolation}
            onDeleteWorkspace={() => setDeleteOpen(true)}
          />

          {/* M59: the pictures handed over with the task. */}
          <TaskAttachments taskId={task.id} attachments={task.attachments} />

          {verification && <VerificationLine view={verification} />}

          {stopLine && (
            <p
              className="line-clamp-3 break-words text-[14px] leading-relaxed"
              style={{ color: 'var(--warn)' }}
              title={brief?.lastPauseReason ?? runData?.lastPauseReason ?? undefined}
            >
              <span aria-hidden="true" className="mr-2 font-bold">
                !
              </span>
              {stopLine}
            </p>
          )}

          {openQuestions.map((q) => (
            <QuestionCard key={q.id} question={q} />
          ))}

          {banner && (
            <AttentionCard
              kind={banner}
              reason={reason}
              pr={pr}
              local={landing.localPending && !openPr}
              ctl={ctl}
              decision={decision}
              planReady={artifacts.status !== 'loading'}
              onShowCode={() => select('code')}
              onWriteFeedback={writeFeedback}
            />
          )}

          <StageStrip task={task} load={stages} />

          <DetailTabs tabs={tabs} selected={tab} onSelect={select} codeCount={files.length > 0 ? files.length : null} />

          {tabs.map((t) =>
            visited.has(t) || t === tab ? (
              <div key={t} role="tabpanel" id={panelId(t)} aria-labelledby={tabId(t)} hidden={t !== tab} className="min-w-0">
                {t === 'progress' && (
                  <ProgressTab
                    task={task}
                    runId={runId}
                    tick={tick}
                    stages={stages}
                    reloadStages={reloadStages}
                    steer={steer}
                  />
                )}
                {t === 'plan' && (
                  <PlanTab
                    artifacts={artifacts}
                    reloadArtifacts={reloadArtifacts}
                    waiting={waitingForPlan}
                    decision={decision}
                    feedbackFocus={feedbackFocus}
                  />
                )}
                {t === 'chat' && <RunConversation runId={runId} artifacts={artifacts} reload={reloadArtifacts} />}
                {t === 'code' && (
                  <div className="flex flex-col gap-4">
                    <RunQuestions load={askedSoFar} />
                    <CodeTab task={task} artifacts={artifacts} reload={reloadArtifacts} files={files} />
                  </div>
                )}
                {t === 'captures' && runId && <CaptureGrid runId={runId} slots={slots} />}
              </div>
            ) : null,
          )}
        </div>
      </div>

      {/* While the plan waits, the plan tab's own note box is where words for the team go —
          a second "팀에게 한마디" box here would be the same thing twice. */}
      {!waitingForPlan && (
        <ReplyBar
          key={view.mode}
          view={view}
          onSend={view.mode === 'steer' ? steer.send : followUp.send}
          busy={view.mode === 'steer' ? steer.busy : followUp.busy}
          error={view.mode === 'steer' ? steer.error : followUp.error}
          lastNote={lastNote}
          stages={stageList}
          consumed={steer.consumed}
          inheritable={task.attachments?.length ?? 0}
        />
      )}

      {ctl.localOpen && <LocalMergeDialog taskId={task.id} ctl={ctl} />}

      {deleteOpen && (
        <Suspense fallback={null}>
          <DeleteWorkspaceDialog
            taskId={task.id}
            onClose={() => setDeleteOpen(false)}
            onDeleted={() => {
              setDeleteOpen(false);
              openPage('new');
              void loadTasks();
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
