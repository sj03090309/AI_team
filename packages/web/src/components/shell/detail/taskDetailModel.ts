import {
  awaitsLocalMerge,
  continuedOnBranch,
  type LocalMergePreview,
  type LocalMergeResult,
  type LocalSyncOutcome,
  type Run,
  type StageRecord,
  type Task,
} from '@aiteam/shared';
import { jobKo, roleKo } from '../../../agents';
import { folderName, formatDuration, stageView } from '../../journey/journeyModel';
import { CANCELLABLE, RETRYABLE, STOPPED, URGENT_PRIORITY } from '../../taskQueue/taskQueueModel';

/**
 * The pure half of the task detail pane (M58): which tab opens first, which
 * buttons a task state offers, what the one bottom input is for, and how the
 * stage strip reads. No React in here, so node:test can pin the wording and
 * the rules.
 */

// --- the run's pull request ---------------------------------------------------

export interface PrInfo {
  number: number | null;
  /** Only ever an http(s) address — it goes into an href. */
  url: string | null;
  mergedAt: string | null;
}

type PrFields = Pick<Run, 'prNumber' | 'prUrl' | 'prMergedAt'>;

/**
 * The run's PR as the pane shows it. The task list's own copy (`brief`) is
 * refetched on every task event, so it is the fresher one right after a merge;
 * the fetched run fills in when the list has nothing for this run.
 */
export function prOf(brief: PrFields | undefined, run: PrFields | undefined): PrInfo | null {
  const src = brief && (brief.prNumber != null || brief.prUrl) ? brief : run;
  if (!src || (src.prNumber == null && !src.prUrl)) return null;
  return {
    number: src.prNumber,
    url: src.prUrl && /^https?:\/\//.test(src.prUrl) ? src.prUrl : null,
    mergedAt: src.prMergedAt,
  };
}

/** A PR that exists and nobody has landed yet — the "이대로 반영하기" case. */
export function hasOpenPr(pr: PrInfo | null): boolean {
  return pr !== null && pr.number !== null && pr.mergedAt === null;
}

// --- the separate workspace's result (M59-E) -----------------------------------

type LandingTask = Pick<Task, 'id' | 'status' | 'workspacePath' | 'position'> &
  Partial<Pick<Task, 'workBranch' | 'isolated' | 'isolatedReason'>>;
type LandingRun = Pick<Run, 'prNumber' | 'prMergedAt'>;

/** Where a task's result stands against the owner's own folder. */
export interface LandingView {
  /** Finished in its own workspace, no PR, still outside the folder — 내 폴더에 반영 is the way in. */
  localPending: boolean;
  /** A later task on the same branch carries this one's result in when that one lands. */
  carried: boolean;
  /** Brought into the folder here, without a PR. */
  landedLocally: boolean;
}

export function landingView(
  task: LandingTask,
  run: LandingRun | undefined,
  tasks: readonly LandingTask[],
): LandingView {
  const merged = Boolean(run?.prMergedAt);
  return {
    localPending: awaitsLocalMerge(task, run, tasks),
    carried: !merged && task.status === 'completed' && continuedOnBranch(task, tasks),
    landedLocally: merged && run?.prNumber == null && Boolean(task.workBranch),
  };
}

export interface MergeFact {
  label: string;
  value: string;
  /** The full text when `value` is shortened (the folder's whole path). */
  title?: string;
}

/** The lines of the 내 폴더에 반영 confirmation: where to, from where, how much. */
export function localMergeFacts(p: LocalMergePreview): MergeFact[] {
  const facts: MergeFact[] = [
    { label: '내 폴더', value: folderName(p.folder), title: p.folder },
    { label: '들어갈 가지', value: p.targetBranch ? `「${p.targetBranch}」` : '가지가 없어요 (특정 커밋에 있어요)' },
    { label: '가져올 가지', value: `「${p.sourceBranch}」` },
  ];
  if (!p.alreadyMerged) {
    facts.push({
      label: '바뀌는 파일',
      value: p.commitCount > 0 ? `${p.fileCount}개 · 커밋 ${p.commitCount}개` : `${p.fileCount}개`,
    });
  }
  return facts;
}

/** The confirm button's words: an already-merged result is only marked. */
export function localMergeButton(p: Pick<LocalMergePreview, 'alreadyMerged'>): string {
  return p.alreadyMerged ? '반영한 걸로 표시' : '반영하기';
}

/** What the header says after 내 폴더에 반영 went through. */
export function localMergeNotice(result: Extract<LocalMergeResult, { ok: true }>): string {
  if (result.alreadyMerged) return '이미 내 폴더에 들어와 있었어요. 반영한 걸로 표시했어요.';
  const files = result.fileCount > 0 ? ` · 파일 ${result.fileCount}개` : '';
  const earlier = result.landedTaskIds.length - 1;
  const along = earlier > 0 ? ` 앞에서 이어 온 작업 ${earlier}개도 함께 들어왔어요.` : '';
  // M62: a merge commit puts together two states no test run has seen as one.
  const untested = result.fastForward ? '' : ' 합친 결과는 아직 테스트하지 않았어요.';
  return `내 폴더(「${result.targetBranch}」)에 반영했어요${files}.${along}${untested}`;
}

/** What the header says after a PR merge — and whether the owner's folder came along (M59-E). */
export function prMergeNotice(localSync: LocalSyncOutcome | null): string {
  return localSync?.message ? `반영했어요. ${localSync.message}` : '반영했어요.';
}

/** Hover text of the 따로 작업 공간 chip: why this task is in one. */
export function isolatedChipTitle(reason: Task['isolatedReason']): string {
  switch (reason) {
    case 'dirty-folder':
      return '폴더에 저장 안 된 변경이 있어서, 그걸 건드리지 않도록 따로 떼어 둔 작업 공간에서 일해요.';
    case 'parent':
      return '아직 반영 전인 앞 작업에 이어서, 그 작업 공간에서 일해요.';
    default:
      return '내 폴더를 건드리지 않도록 따로 떼어 둔 작업 공간에서 일해요. 같은 폴더의 다른 작업과 동시에 할 수도 있어요.';
  }
}

const GOING: ReadonlySet<Task['status']> = new Set(['pending', 'running', 'paused']);

/**
 * The line under the header of a task in its own workspace: why it went there
 * when the owner did not ask (the folder had unsaved changes; it continues
 * unmerged work), and — until it has landed — that the folder is still as it
 * was. Null for a task in the folder itself, or when the 내 차례 card already
 * says it.
 */
export function isolationNote(task: LandingTask, landing: LandingView, pr: PrInfo | null): string | null {
  if (!task.isolated) return null;
  const going = GOING.has(task.status);
  const why =
    task.isolatedReason === 'dirty-folder'
      ? going
        ? '폴더에 저장 안 된 변경이 있어서, 건드리지 않게 따로 작업 공간에서 해요.'
        : '폴더에 저장 안 된 변경이 있어서, 건드리지 않게 따로 작업 공간에서 했어요.'
      : task.isolatedReason === 'parent'
        ? going
          ? '아직 반영 전인 앞 작업에 이어서, 같은 작업 공간에서 해요.'
          : '반영 전이던 앞 작업에 이어서, 같은 작업 공간에서 했어요.'
        : null;
  const landed = landing.landedLocally || Boolean(pr?.mergedAt);
  const after = landed
    ? null
    : landing.carried
      ? '이어서 시킨 작업을 반영하면 이 결과도 함께 들어와요.'
      : going
        ? '결과는 끝난 뒤 ‘내 폴더에 반영’을 눌러야 내 폴더에 들어와요.'
        : task.status === 'needs-review'
          ? '받아들인 뒤 반영해야 내 폴더에 들어와요.'
          : task.status === 'failed' || task.status === 'cancelled'
            ? '내 폴더는 그대로예요.'
            : null; // completed and waiting: the 내 차례 card says what to do
  const text = [why, after].filter(Boolean).join(' ');
  return text || null;
}

// --- tabs -------------------------------------------------------------------

export type DetailTab = 'progress' | 'plan' | 'chat' | 'code' | 'captures';

export const TAB_LABEL: Record<DetailTab, string> = {
  progress: '진행',
  plan: '계획',
  chat: '팀 대화',
  code: '바뀐 코드',
  captures: '화면 전후',
};

/** True while the task is parked for the owner's OK on the planner's plan — not on a usage limit. */
export function isWaitingForPlan(task: Pick<Task, 'status' | 'holdReason'>): boolean {
  return task.status === 'paused' && task.holdReason === 'plan-approval';
}

/**
 * The tab a task opens on: what the owner most likely came for. A stopped task
 * (failed, cancelled) opens on 진행, where the stage that stopped is visible.
 */
export function defaultTab(task: Pick<Task, 'status' | 'holdReason'>): DetailTab {
  if (isWaitingForPlan(task)) return 'plan';
  switch (task.status) {
    case 'needs-review':
      return 'code';
    case 'completed':
      return 'chat';
    default:
      return 'progress';
  }
}

/** The tabs in reading order; 화면 전후 only exists for a run that has captures. */
export function visibleTabs(hasCaptures: boolean): DetailTab[] {
  return hasCaptures ? ['progress', 'plan', 'chat', 'code', 'captures'] : ['progress', 'plan', 'chat', 'code'];
}

/**
 * Where a key press moves the tab focus, or null when the key is not one the
 * tab list handles. Left/right wrap around; Home/End jump to the ends.
 */
export function tabAfterKey(tabs: readonly DetailTab[], current: DetailTab, key: string): DetailTab | null {
  if (tabs.length === 0) return null;
  const i = Math.max(0, tabs.indexOf(current));
  switch (key) {
    case 'ArrowRight':
      return tabs[(i + 1) % tabs.length];
    case 'ArrowLeft':
      return tabs[(i - 1 + tabs.length) % tabs.length];
    case 'Home':
      return tabs[0];
    case 'End':
      return tabs[tabs.length - 1];
    default:
      return null;
  }
}

/** A selected tab that has since gone away (captures vanished) falls back to 진행. */
export function resolveTab(tabs: readonly DetailTab[], selected: DetailTab): DetailTab {
  return tabs.includes(selected) ? selected : 'progress';
}

// --- the owner's turn -------------------------------------------------------

/** What the one warm "내 차례" card is about. At most one is shown. */
export type BannerKind = 'plan' | 'failed' | 'review' | 'merge';

/**
 * The owner's pending decision on this task, most blocking first. `toLand`:
 * the result still has to be let in — a PR nobody has merged yet, or (M59-E)
 * a separate workspace's result waiting for 내 폴더에 반영.
 */
export function bannerFor(task: Pick<Task, 'status' | 'holdReason'>, toLand: boolean): BannerKind | null {
  if (isWaitingForPlan(task)) return 'plan';
  if (task.status === 'failed') return 'failed';
  if (task.status === 'needs-review') return 'review';
  if (task.status === 'completed' && toLand) return 'merge';
  return null;
}

/**
 * The stop reason line under the header. A failed or reviewed task already
 * says its reason inside the 내 차례 card, so it is not repeated there; and a
 * task waiting for its plan is not "stopped" in that sense.
 */
export function showsStopLine(task: Pick<Task, 'status' | 'holdReason'>, banner: BannerKind | null): boolean {
  if (isWaitingForPlan(task) || !STOPPED.has(task.status)) return false;
  return banner !== 'failed' && banner !== 'review';
}

// --- actions ----------------------------------------------------------------

/** Every button a task can have; the pane decides where each one sits. */
export type TaskAction =
  | 'cancel'
  | 'retry'
  | 'accept'
  | 'merge'
  | 'mergeLocal'
  | 'bump'
  | 'edit'
  | 'removeFromList'
  | 'deleteWorkspace';

export interface ActionPlan {
  /** Buttons drawn in the header. */
  visible: TaskAction[];
  /** Behind 더 보기, in menu order. */
  more: TaskAction[];
}

/** Which actions the 내 차례 card carries itself, so the header does not repeat them. */
const CARRIED_BY_BANNER: Record<BannerKind, readonly TaskAction[]> = {
  plan: [],
  failed: ['retry'],
  review: ['accept'],
  merge: ['merge', 'mergeLocal'],
};

/**
 * What a task offers right now. The header shows the one or two actions that
 * move the task along; everything else goes behind 더 보기. An action the
 * 내 차례 card already carries is left out of both — one place for one button.
 *
 * Same rules as the old row buttons: 다시 시도 on failed / cancelled /
 * needs-review, 그만두기 on pending / running / paused, 먼저 하기 and 요청
 * 고치기 only before it starts, 목록에서 지우기 never while it runs.
 */
export function taskActions(
  task: Pick<Task, 'status' | 'priority' | 'holdReason'>,
  opts: { hasOpenPr: boolean; banner: BannerKind | null; localMerge?: boolean },
): ActionPlan {
  const { status } = task;
  const applicable = new Set<TaskAction>();
  if (status === 'needs-review') applicable.add('accept');
  if (opts.hasOpenPr) applicable.add('merge');
  // M59-E: no PR to merge — the result goes straight into the owner's folder.
  else if (opts.localMerge && status === 'completed') applicable.add('mergeLocal');
  if (RETRYABLE.has(status)) applicable.add('retry');
  if (CANCELLABLE.has(status)) applicable.add('cancel');
  if (status === 'pending' && task.priority < URGENT_PRIORITY) applicable.add('bump');
  if (status === 'pending') applicable.add('edit');
  if (status !== 'running') applicable.add('removeFromList');
  applicable.add('deleteWorkspace');

  const wanted: TaskAction[] =
    status === 'needs-review'
      ? ['accept', 'retry']
      : status === 'failed' || status === 'cancelled'
        ? ['retry']
        : opts.hasOpenPr
          ? ['merge']
          : applicable.has('mergeLocal')
            ? ['mergeLocal']
            : CANCELLABLE.has(status)
            ? ['cancel']
            : [];

  const carried: readonly TaskAction[] = opts.banner ? CARRIED_BY_BANNER[opts.banner] : [];
  const visible = wanted.filter((a) => applicable.has(a) && !carried.includes(a));
  const order: TaskAction[] = ['edit', 'bump', 'retry', 'cancel', 'removeFromList', 'deleteWorkspace'];
  const more = order.filter((a) => applicable.has(a) && !visible.includes(a) && !carried.includes(a));
  return { visible, more };
}

// --- the one bottom input ----------------------------------------------------

export type InputMode = 'steer' | 'followUp';

export interface InputView {
  mode: InputMode;
  label: string;
  placeholder: string;
  submitLabel: string;
  busyLabel: string;
  enabled: boolean;
  /** Why it is off, or what happens to what is written — shown under the box. */
  hint: string | null;
}

/** Where a note goes, said under the box while the task is going. */
function steerHint(task: Pick<Task, 'status' | 'runId'> & Partial<Pick<Task, 'engine'>>): string {
  if (!task.runId) return '아직 시작 전이라 보낼 곳이 없어요.';
  // M59: a Claude teammate who is working takes it in the middle of the stage.
  if (task.engine === 'claude' && task.status === 'running') return '지금 일하는 팀원에게 바로 전달돼요.';
  return '지금 하는 단계가 끝난 뒤, 다음 단계가 시작될 때 팀에게 전달돼요.';
}

/**
 * The bottom input merges two old ones. While the task is going it is a note to
 * the team (straight into the working stage on Claude, otherwise handed to the
 * next stage that starts); once it is finished it is the follow-up that builds
 * on the result. A follow-up is only possible on a finished task that is still
 * the newest in its folder — so for the other states the box stays, switched
 * off, and says what to do instead.
 */
export function inputView(
  task: Pick<Task, 'status' | 'runId'> & Partial<Pick<Task, 'engine'>>,
  opts: { isLatest: boolean },
): InputView {
  switch (task.status) {
    case 'pending':
    case 'running':
    case 'paused':
      return {
        mode: 'steer',
        label: '팀에게 한마디',
        placeholder: task.runId ? '예) 버튼 색은 초록으로 맞춰 주세요' : '작업이 시작되면 쓸 수 있어요',
        submitLabel: '보내기',
        busyLabel: '보내는 중…',
        enabled: task.runId !== null,
        hint: steerHint(task),
      };
    case 'completed':
      return {
        ...FOLLOW_UP,
        enabled: opts.isLatest,
        hint: opts.isLatest
          ? '앞에서 만든 내용은 팀이 이미 알고 있어요. 새로 넣을 것만 적어 주세요.'
          : '이 폴더에 더 최근 작업이 있어요. 가장 최근 작업에서 이어서 시켜 주세요.',
      };
    case 'needs-review':
      return { ...FOLLOW_UP, enabled: false, hint: '받아들이면 이어서 시킬 수 있어요.' };
    case 'failed':
    case 'cancelled':
      return { ...FOLLOW_UP, enabled: false, hint: '다시 시도하면 멈춘 곳부터 이어서 해요.' };
  }
}

const FOLLOW_UP = {
  mode: 'followUp',
  label: '이어서 시키기',
  placeholder: '예) 알림 기능도 넣어 주세요',
  submitLabel: '시키기',
  busyLabel: '맡기는 중…',
} as const;

// --- stage strip --------------------------------------------------------------

export type CellTone = 'done' | 'current' | 'turn' | 'danger' | 'rest';

export interface StripCell {
  key: string;
  /** Who does this stage: "기획자", "서버 담당". */
  label: string;
  /** What that teammate does, for the hover text. */
  job: string;
  /** How it stands, in words: "끝남 54초", "하는 중", "아직". */
  state: string;
  tone: CellTone;
}

function lengthOf(stage: StageRecord): string {
  const start = stage.startedAt ? Date.parse(stage.startedAt) : NaN;
  const end = stage.endedAt ? Date.parse(stage.endedAt) : NaN;
  if (Number.isNaN(start) || Number.isNaN(end) || end - start < 1000) return '';
  return ` ${formatDuration(end - start)}`;
}

/**
 * One cell per stage. Colour is only the second signal — every cell says its
 * state in words. A stage the owner is holding up (the plan waiting for OK, or
 * the last one waiting for a look) is marked "내 차례", and a stage whose
 * record still says "하는 중" while the task itself is not running is shown as
 * stopped rather than as live.
 */
export function stripCells(task: Pick<Task, 'status' | 'holdReason'>, stages: readonly StageRecord[]): StripCell[] {
  const waitingForPlan = isWaitingForPlan(task);
  const live = task.status === 'running';
  const lastWalked = [...stages].map((s) => s.status).lastIndexOf('completed');

  const cells = stages.map((s, i): StripCell => {
    const base = { key: `${s.stage}-${i}`, label: roleKo(s.role), job: jobKo(s.role) };
    switch (s.status) {
      case 'completed':
        return { ...base, state: `${stageView('completed').label}${lengthOf(s)}`, tone: 'done' };
      case 'running':
        return live
          ? { ...base, state: stageView('running').label, tone: 'current' }
          : { ...base, state: '멈춰 있음', tone: 'rest' };
      case 'failed':
        return { ...base, state: stageView('failed').label, tone: 'danger' };
      case 'skipped':
        return { ...base, state: stageView('skipped').label, tone: 'rest' };
      default:
        return { ...base, state: '아직', tone: 'rest' };
    }
  });

  if (waitingForPlan) {
    const next = stages.findIndex((s) => s.status === 'pending');
    if (next !== -1) cells[next] = { ...cells[next], state: '내 확인 기다림', tone: 'turn' };
  } else if (task.status === 'needs-review' && lastWalked !== -1 && cells[lastWalked].tone === 'done') {
    cells[lastWalked] = { ...cells[lastWalked], state: '내가 볼 차례', tone: 'turn' };
  }
  return cells;
}
