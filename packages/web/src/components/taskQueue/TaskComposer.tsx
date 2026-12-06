import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { TaskPrecheck, TaskPrecheckRequest } from '@aiteam/shared';
import { createSchedule, createTask, createTasksBatch, precheckTask } from '../../api/client';
import {
  DEFAULT_SCHEDULE_DRAFT,
  draftRule,
  scheduledNotice,
  type ScheduleDraft,
} from '../schedules/scheduleModel';
import { useScheduleTick } from '../schedules/scheduleTick';
import { useRunStore } from '../../store/runStore';
import { openTask } from '../../store/shellStore';
import { attachBlockReason } from '../attachments/attachModel';
import { ImageAttachments } from '../attachments/ImageAttachments';
import { useImageAttachments } from '../attachments/useImageAttachments';
import { EnginePicker } from './EnginePicker';
import { PrecheckNotice } from './PrecheckNotice';
import { AdvancedOptions, SoloToggle, TaskOptions } from './TaskOptions';
import { WorkspacePicker } from './WorkspacePicker';
import {
  engineSubmitBlock,
  planHint,
  ISOLATED_BY_DEFAULT,
  precheckKey,
  rememberWorkspace,
  splitPromptLines,
  URGENT_PRIORITY,
} from './taskQueueModel';
import { useEngineChoice } from './useEngineChoice';
import { useWorkspaceChoice } from './useWorkspaceChoice';

/**
 * "한 줄에 하나씩" takes planFirst / isolated too, but the batch call's declared
 * input predates them — this is the same call with the two extra fields.
 */
type BatchInput = Parameters<typeof createTasksBatch>[0];

/** The key that hands it over: ⌘ on a Mac, Ctrl elsewhere. */
const SEND_KEY = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

/**
 * What the old queue passed down because its follow-up and edit boxes shared
 * the one-submission-at-a-time flag and the message line. The new-task page
 * has no such neighbours, so every part is optional: left out, the composer
 * keeps its own.
 */
export interface ComposerShared {
  submitting: boolean;
  setSubmitting: (submitting: boolean) => void;
  submitInFlight: MutableRefObject<boolean>;
  error: string | null;
  setError: (error: string | null) => void;
  notice: string | null;
}

/**
 * The new-task card (M58): what to make, in which folder, with which AI, and
 * the few switches that matter — plan first, own workspace, when. Everything
 * rarer sits behind 자세한 설정. ⌘/Ctrl + Enter hands it over; a task that
 * starts now opens right away, a scheduled one says so and stays.
 */
export function TaskComposer({
  autoFocus = false,
  ...shared
}: Partial<ComposerShared> & {
  /** Put the cursor in the text box when it appears (the page was opened on purpose). */
  autoFocus?: boolean;
}) {
  const presets = useRunStore((s) => s.presets);
  const loadTasks = useRunStore((s) => s.loadTasks);
  const taskDraft = useRunStore((s) => s.taskDraft);
  const setTaskDraft = useRunStore((s) => s.setTaskDraft);
  const folderFilter = useRunStore((s) => s.folderFilter);

  const [ownSubmitting, setOwnSubmitting] = useState(false);
  const ownInFlight = useRef(false);
  const [ownError, setOwnError] = useState<string | null>(null);
  const submitting = shared.submitting ?? ownSubmitting;
  const setSubmitting = shared.setSubmitting ?? setOwnSubmitting;
  const submitInFlight = shared.submitInFlight ?? ownInFlight;
  const error = shared.error !== undefined ? shared.error : ownError;
  const setError = shared.setError ?? setOwnError;

  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const promptRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (autoFocus) promptRef.current?.focus();
  }, [autoFocus]);

  // A scouted idea arrives here rather than going straight into the queue
  // (M26): it describes a program that doesn't exist yet, so the folder is the
  // one thing only the owner can supply. Filling the form and putting the
  // cursor in it asks that question instead of guessing at the answer.
  useEffect(() => {
    if (taskDraft == null) return;
    setPrompt(taskDraft);
    setSplitLines(false);
    setTaskDraft(null);
    promptRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    promptRef.current?.focus();
  }, [taskDraft, setTaskDraft]);
  const [preset, setPreset] = useState('');
  const { workspacePath, setWorkspacePath, workspaces, workspaceLoadState, manualPath, setManualPath } =
    useWorkspaceChoice();
  /** Which coding agent does this task (M51). */
  const { engine, pickEngine, engines, checkingEngine, engineError, recheck } = useEngineChoice();
  const [urgent, setUrgent] = useState(false);
  /** ④ Stop after the plan and wait for the owner's OK (M55). */
  const [planFirst, setPlanFirst] = useState(false);
  /**
   * ① Run in its own workspace beside other work in the same repository (M55).
   * On by default (M59-E): the owner's folder stays untouched until 내 폴더에 반영.
   * Always sent as a plain true/false — the server's own default stays off for
   * callers that never ask (API compatibility).
   */
  const [isolated, setIsolated] = useState(ISOLATED_BY_DEFAULT);
  /** 혼자 빠르게 — one engineer, nothing else (M59). */
  const [solo, setSolo] = useState(false);
  /** "한 줄에 하나씩" — split the text into one task per line (M15). */
  const [splitLines, setSplitLines] = useState(false);
  /** The rarely touched settings, folded away. */
  const [showAdvanced, setShowAdvanced] = useState(false);
  /** ⑧ (M56) 지금 맡길지, 정해진 시각에 맡길지. */
  const [schedule, setSchedule] = useState<ScheduleDraft>(DEFAULT_SCHEDULE_DRAFT);
  const scheduling = schedule.when !== 'now';
  /** What a request that did not open a task (a schedule, a batch) has to say. */
  const [doneNote, setDoneNote] = useState<string | null>(null);
  /** 사진 첨부 (M59): pasted, dropped or picked pictures, shrunk in the browser. */
  const attach = useImageAttachments({ disabled: submitting });
  const bumpSchedules = useScheduleTick((s) => s.bump);

  // Picking a folder tab also points the new task at it: the tab is where the
  // owner is working. Only folders the picker knows can be selected.
  useEffect(() => {
    if (!folderFilter || manualPath) return;
    const known = [...workspaces.recent, ...workspaces.discovered].some((w) => w.path === folderFilter);
    if (known) setWorkspacePath(folderFilter);
  }, [folderFilter, manualPath, workspaces, setWorkspacePath]);

  const lineCount = splitPromptLines(prompt).length;

  const effectivePreset = preset || 'auto';

  // Live "who will work on this" preview plus the submit-time check (M59),
  // one request to the scheduler's own planner. Automatic assignment shouldn't
  // be a black box, and "this part the team can't do" is worth hearing while
  // the owner is still typing. Debounced because it fires on every keystroke.
  const checkInput: TaskPrecheckRequest = {
    prompt: prompt.trim(),
    preset: effectivePreset,
    planFirst,
    solo: solo && effectivePreset === 'auto',
    workspacePath: workspacePath.trim() || undefined,
    engine,
  };
  const key = precheckKey(checkInput);
  const [checked, setChecked] = useState<{ key: string; result: TaskPrecheck } | null>(null);
  useEffect(() => {
    if (!checkInput.prompt) {
      setChecked(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      precheckTask(checkInput)
        .then((result) => !cancelled && setChecked({ key, result }))
        .catch(() => !cancelled && setChecked(null));
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // `key` is checkInput, serialised — the object itself is new every render.
  }, [key]);
  const current = checked?.key === key ? checked.result : null;
  const plan = effectivePreset === 'auto' ? current : null;
  const warnings = current?.warnings ?? [];

  const engineBlock = engineSubmitBlock(checkingEngine, engines?.[engine], engineError);

  async function handleAdd() {
    if (submitInFlight.current) return;
    if (!prompt.trim()) {
      setError('무엇을 만들지 적어주세요.');
      promptRef.current?.focus();
      return;
    }
    if (!workspacePath.trim()) {
      setError('어느 폴더에서 작업할지 골라주세요.');
      return;
    }
    if (engineBlock !== null) {
      setError(engineBlock);
      return;
    }
    if (attach.preparing) {
      setError('사진을 줄이는 중이에요. 잠깐 뒤에 다시 눌러 주세요.');
      return;
    }
    const attachBlock = attachBlockReason({ count: attach.images.length, scheduling, splitLines });
    if (attachBlock) {
      setError(attachBlock);
      return;
    }
    submitInFlight.current = true;
    setSubmitting(true);
    setError(null);
    setDoneNote(null);
    try {
      // The check has to have been seen for exactly this card (M59). Typed and
      // sent before the debounced check came back: ask now, and if the team
      // can't do part of it, stop here — the card now asks, and the next press
      // (그래도 맡기기) hands it over. Never blocks beyond that: a failed check
      // lets the task through.
      if (checked?.key !== key) {
        const fresh = await precheckTask(checkInput).catch(() => null);
        if (fresh) setChecked({ key, result: fresh });
        if (fresh && fresh.warnings.length > 0) return;
      }

      // 예약: 지금 큐에 넣지 않고, 정해진 시각에 서버가 넣도록 예약만 만든다 (M56-⑧).
      if (scheduling) {
        const rule = draftRule(schedule);
        if (!rule) {
          setError('예약 시각을 00:00 ~ 23:59 로 골라주세요.');
          return;
        }
        if (splitLines) {
          setError('예약은 한 번에 하나씩만 만들 수 있어요. 자세한 설정에서 “한 줄에 하나씩 따로 맡기기”를 꺼 주세요.');
          return;
        }
        const created = await createSchedule({
          title: title.trim() || undefined,
          prompt: prompt.trim(),
          preset: effectivePreset || undefined,
          workspacePath: workspacePath.trim(),
          engine,
          planFirst: planFirst || undefined,
          isolated,
          solo: checkInput.solo || undefined,
          repeat: rule.repeat,
          timeOfDay: rule.timeOfDay,
          weekday: rule.weekday ?? null,
        });
        rememberWorkspace(workspacePath.trim());
        setDoneNote(scheduledNotice(created));
        setTitle('');
        setPrompt('');
        setUrgent(false);
        setPlanFirst(false);
        setIsolated(ISOLATED_BY_DEFAULT);
        setSolo(false);
        setSchedule({ ...schedule, when: 'now' });
        bumpSchedules();
        return;
      }

      // 한 줄에 하나씩 모드: 여러 개를 한 번에 큐에 넣는다. 제목·긴급은 여러
      // 건에 그대로 복사하면 의미가 흐려지므로 이 모드에서는 쓰지 않는다.
      if (splitLines) {
        const prompts = splitPromptLines(prompt);
        if (prompts.length === 0) {
          setError('내용이 있는 줄이 하나도 없어요.');
          return;
        }
        const batch: BatchInput = {
          prompts,
          workspacePath: workspacePath.trim(),
          preset: effectivePreset || undefined,
          engine,
          planFirst: planFirst || undefined,
          isolated,
          solo: checkInput.solo || undefined,
        };
        const created = await createTasksBatch(batch);
        rememberWorkspace(workspacePath.trim());
        setTitle('');
        setPrompt('');
        setUrgent(false);
        setPlanFirst(false);
        setIsolated(ISOLATED_BY_DEFAULT);
        setSolo(false);
        await loadTasks();
        setDoneNote(`${created.length}개의 일을 줄마다 따로 맡겼어요. 왼쪽 목록에서 볼 수 있어요.`);
        return;
      }

      const created = await createTask({
        title: title.trim() || undefined,
        prompt: prompt.trim(),
        preset: effectivePreset || undefined,
        workspacePath: workspacePath.trim(),
        priority: urgent ? URGENT_PRIORITY : undefined,
        engine,
        planFirst: planFirst || undefined,
        isolated,
        solo: checkInput.solo || undefined,
        images: attach.uploads,
      });
      attach.clear();
      // Keep the folder selected — queueing several tasks against one project
      // is the normal case, and re-picking it every time is the annoyance
      // this picker exists to remove.
      rememberWorkspace(workspacePath.trim());
      // Wait for the list to know the new task, or the pane would open onto "찾지 못했어요".
      await loadTasks();
      openTask(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      submitInFlight.current = false;
      setSubmitting(false);
    }
  }

  const hasText = prompt.trim().length > 0;
  const submitDisabled = submitting || checkingEngine || !engines?.[engine]?.ready;
  const note = doneNote ?? shared.notice ?? null;

  return (
    <div
      className="flex flex-col gap-5 p-6 max-sm:p-4"
      style={{
        border: attach.dragging ? '1px dashed var(--accent)' : '1px solid var(--line)',
        borderRadius: 'var(--r-lg)',
        background: 'var(--surface-2)',
      }}
      // A picture dropped anywhere on the card is attached (M59).
      {...attach.dropProps}
      onKeyDown={(e) => {
        // ⌘/Ctrl + Enter from anywhere in the card. Not while a Korean word is
        // still being composed — that Enter belongs to the IME.
        if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return;
        e.preventDefault();
        void handleAdd();
      }}
    >
      <div className="flex flex-col gap-2">
        <label className="h-label" htmlFor="task-composer-input">
          무엇을 맡길까요?
        </label>
        <textarea
          id="task-composer-input"
          ref={promptRef}
          rows={4}
          className="field min-h-[112px] resize-y leading-relaxed"
          placeholder="예) 로그인 세션이 만료되면 로그인 화면으로 보내 주세요"
          value={prompt}
          onChange={(e) => {
            setPrompt(e.target.value);
            setDoneNote(null);
          }}
          onPaste={attach.onPaste}
          disabled={submitting}
        />
        {/* 버그 화면이나 원하는 디자인을 사진으로 (M59). */}
        <ImageAttachments
          state={attach}
          disabled={submitting}
          note={attachBlockReason({ count: attach.images.length, scheduling, splitLines })}
        />
        {/* Who picks this up shouldn't be a black box — say it in a sentence,
            once there is something to say it about. 혼자 빠르게 sits right
            beside it, since it is that sentence it changes (M59). */}
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-1 basis-[240px] flex-col gap-1">
            {hasText && (
              <p
                className="flex min-w-0 items-start gap-2 text-[13px] leading-relaxed"
                style={{ color: plan || effectivePreset !== 'auto' ? 'var(--text-2)' : 'var(--text-3)' }}
              >
                <span aria-hidden="true" style={{ opacity: 0.65 }}>
                  {splitLines ? '≡' : '›'}
                </span>
                <span className="min-w-0 break-words">
                  {planHint({ splitLines, lineCount, preset: effectivePreset, plan, engine })}
                  {!splitLines && lineCount > 1 && ' 줄이 여러 개예요 — 자세한 설정에서 “한 줄에 하나씩”을 켜면 줄마다 따로 맡겨요.'}
                </span>
              </p>
            )}
            {hasText && plan?.reason && !splitLines && (
              <p className="break-words pl-[18px] text-[13px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
                {plan.reason}
              </p>
            )}
          </div>
          <SoloToggle solo={solo} setSolo={setSolo} preset={effectivePreset} disabled={submitting} />
        </div>
        {hasText && <PrecheckNotice warnings={warnings} mode="ask" />}
      </div>

      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,320px),1fr))] gap-5">
        <WorkspacePicker
          workspacePath={workspacePath}
          setWorkspacePath={setWorkspacePath}
          workspaces={workspaces}
          workspaceLoadState={workspaceLoadState}
          manualPath={manualPath}
          setManualPath={setManualPath}
          submitting={submitting}
        />
        <EnginePicker
          compact
          engine={engine}
          pickEngine={pickEngine}
          engines={engines}
          checkingEngine={checkingEngine}
          engineError={engineError}
          recheck={recheck}
          submitting={submitting}
        />
      </div>

      <TaskOptions
        planFirst={planFirst}
        setPlanFirst={setPlanFirst}
        solo={checkInput.solo === true}
        isolated={isolated}
        setIsolated={setIsolated}
        schedule={schedule}
        setSchedule={setSchedule}
        submitting={submitting}
      />

      <div className="flex flex-col gap-3">
        <button
          type="button"
          className="btn-quiet min-h-[40px] self-start text-[14px]"
          onClick={() => setShowAdvanced((v) => !v)}
          aria-expanded={showAdvanced}
          aria-controls="task-composer-advanced"
        >
          자세한 설정
          <span aria-hidden="true">{showAdvanced ? '▴' : '▾'}</span>
        </button>
        {showAdvanced && (
          <AdvancedOptions
            title={title}
            setTitle={setTitle}
            preset={effectivePreset}
            setPreset={setPreset}
            presets={presets}
            urgent={urgent}
            setUrgent={setUrgent}
            splitLines={splitLines}
            setSplitLines={setSplitLines}
            submitting={submitting}
          />
        )}
      </div>

      <div aria-live="polite" className="empty:hidden">
        {note && !error && (
          <p
            className="flex items-start gap-2 p-3 text-[14px]"
            style={{ borderRadius: 'var(--r-md)', background: 'var(--ok-dim)', color: 'var(--ok)' }}
            role="status"
          >
            <span aria-hidden="true">✓</span>
            <span className="min-w-0 break-words">{note}</span>
          </p>
        )}
        {error && (
          <p
            className="flex items-start gap-2 p-3 text-[14px]"
            style={{
              borderRadius: 'var(--r-md)',
              background: 'var(--danger-dim)',
              border: '1px solid color-mix(in srgb, var(--danger) 35%, transparent)',
              color: 'var(--text-1)',
            }}
            role="alert"
          >
            <span aria-hidden="true" className="font-bold" style={{ color: 'var(--danger)' }}>
              !
            </span>
            <span className="min-w-0 break-words">{error}</span>
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
        <span className="text-[13px] max-sm:hidden" style={{ color: 'var(--text-3)' }}>
          <kbd className="kbd">{SEND_KEY}</kbd> <kbd className="kbd">Enter</kbd> 로 {scheduling ? '예약해요' : '맡겨요'}
        </span>
        <button
          type="button"
          className="btn-primary min-w-[120px]"
          onClick={() => void handleAdd()}
          disabled={submitDisabled}
          title={engines?.[engine]?.ready ? undefined : '선택한 AI의 로그인을 먼저 확인해 주세요'}
        >
          {submitting
            ? scheduling
              ? '예약하는 중…'
              : '맡기는 중…'
            : `${hasText && warnings.length > 0 ? '그래도 ' : ''}${scheduling ? '예약하기' : '맡기기'}`}
        </button>
      </div>
    </div>
  );
}
