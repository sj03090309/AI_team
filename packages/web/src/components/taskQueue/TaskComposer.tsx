import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { createSchedule, createTask, createTasksBatch, previewPlan, type PlanPreview } from '../../api/client';
import {
  DEFAULT_SCHEDULE_DRAFT,
  draftHint,
  draftRule,
  scheduledNotice,
  type ScheduleDraft,
} from '../schedules/scheduleModel';
import { useScheduleTick } from '../schedules/scheduleTick';
import { useRunStore } from '../../store/runStore';
import { EnginePicker } from './EnginePicker';
import { TaskOptions } from './TaskOptions';
import { WorkspacePicker } from './WorkspacePicker';
import {
  engineSubmitBlock,
  planHint,
  rememberWorkspace,
  splitPromptLines,
  URGENT_PRIORITY,
} from './taskQueueModel';
import { useEngineChoice } from './useEngineChoice';
import { useWorkspaceChoice } from './useWorkspaceChoice';

/** Narrow enough that the long placeholder would wrap out of sight inside the one-line input. */
const NARROW = '(max-width: 640px)';

/** Whether the screen is narrow, following a resize or a turn of the phone. */
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW).matches);
  useEffect(() => {
    const mq = window.matchMedia(NARROW);
    const onChange = () => setNarrow(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return narrow;
}

/** The input grows with what is typed, up to this tall, then scrolls. */
const MAX_INPUT_HEIGHT = 160;

/**
 * "한 줄에 하나씩" takes planFirst / isolated too, but the batch call's declared
 * input predates them — this is the same call with the two extra fields.
 */
type BatchInput = Parameters<typeof createTasksBatch>[0];

/**
 * The add-task line under the list: `> 새 작업`, the text, the folder, 옵션,
 * 맡기기. Everything rarely touched — which AI, the task's name, which team,
 * plan first, own workspace, one task per line — sits behind 옵션.
 *
 * `submitting`/`error` are owned by the queue because the rows' follow-up box
 * and buttons share them — one submission in flight at a time, one message line.
 */
export function TaskComposer({
  submitting,
  setSubmitting,
  submitInFlight,
  error,
  setError,
  notice,
}: {
  submitting: boolean;
  setSubmitting: (submitting: boolean) => void;
  submitInFlight: MutableRefObject<boolean>;
  error: string | null;
  setError: (error: string | null) => void;
  notice: string | null;
}) {
  const presets = useRunStore((s) => s.presets);
  const loadTasks = useRunStore((s) => s.loadTasks);
  const taskDraft = useRunStore((s) => s.taskDraft);
  const setTaskDraft = useRunStore((s) => s.setTaskDraft);
  const folderFilter = useRunStore((s) => s.folderFilter);

  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const promptRef = useRef<HTMLTextAreaElement>(null);

  // A scouted idea arrives here rather than going straight into the queue
  // (M26): it describes a program that doesn't exist yet, so the folder is the
  // one thing only the owner can supply. Filling the form and scrolling to it
  // asks that question instead of guessing at the answer.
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
  /** ① Run in its own workspace beside other work in the same repository (M55). */
  const [isolated, setIsolated] = useState(false);
  /** "한 줄에 하나씩" — split the text into one task per line (M15). */
  const [splitLines, setSplitLines] = useState(false);
  /** Everything but the text and the folder lives behind 옵션. */
  const [showOptions, setShowOptions] = useState(false);
  /** ⑧ (M56) 지금 맡길지, 정해진 시각에 맡길지. */
  const [schedule, setSchedule] = useState<ScheduleDraft>(DEFAULT_SCHEDULE_DRAFT);
  const scheduling = schedule.when !== 'now';
  const [scheduledNote, setScheduledNote] = useState<string | null>(null);
  const bumpSchedules = useScheduleTick((s) => s.bump);

  // Picking a folder tab above also points the new task at it: the tab is
  // where the owner is working. Only folders the picker knows can be selected.
  useEffect(() => {
    if (!folderFilter || manualPath) return;
    const known = [...workspaces.recent, ...workspaces.discovered].some((w) => w.path === folderFilter);
    if (known) setWorkspacePath(folderFilter);
  }, [folderFilter, manualPath, workspaces, setWorkspacePath]);

  const lineCount = splitPromptLines(prompt).length;

  const effectivePreset = preset || 'auto';

  // The input grows to fit what was typed or pasted, then scrolls.
  useEffect(() => {
    const el = promptRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_INPUT_HEIGHT)}px`;
  }, [prompt]);

  // Live "who will work on this" preview. Automatic assignment shouldn't be a
  // black box — the operator sees the team before queueing. Debounced because
  // it fires on every keystroke in the prompt box.
  const [plan, setPlan] = useState<PlanPreview | null>(null);
  useEffect(() => {
    if (effectivePreset !== 'auto' || !prompt.trim()) {
      setPlan(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      previewPlan(prompt.trim(), planFirst)
        .then((p) => !cancelled && setPlan(p))
        .catch(() => !cancelled && setPlan(null));
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [prompt, effectivePreset, planFirst]);

  const engineBlock = engineSubmitBlock(checkingEngine, engines?.[engine], engineError);

  async function handleAdd() {
    if (submitInFlight.current) return;
    if (!prompt.trim()) {
      setError('무엇을 만들지 적어주세요.');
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
    submitInFlight.current = true;
    setSubmitting(true);
    setError(null);
    setScheduledNote(null);
    try {
      // 예약: 지금 큐에 넣지 않고, 정해진 시각에 서버가 넣도록 예약만 만든다 (M56-⑧).
      if (scheduling) {
        const rule = draftRule(schedule);
        if (!rule) {
          setError('예약 시각을 00:00 ~ 23:59 로 골라주세요.');
          return;
        }
        if (splitLines) {
          setError('예약은 한 번에 하나씩만 만들 수 있어요. 옵션에서 “한 줄에 하나씩 따로 맡기기”를 꺼 주세요.');
          return;
        }
        const created = await createSchedule({
          title: title.trim() || undefined,
          prompt: prompt.trim(),
          preset: effectivePreset || undefined,
          workspacePath: workspacePath.trim(),
          engine,
          planFirst: planFirst || undefined,
          isolated: isolated || undefined,
          repeat: rule.repeat,
          timeOfDay: rule.timeOfDay,
          weekday: rule.weekday ?? null,
        });
        rememberWorkspace(workspacePath.trim());
        setScheduledNote(scheduledNotice(created));
        setTitle('');
        setPrompt('');
        setUrgent(false);
        setPlanFirst(false);
        setIsolated(false);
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
          isolated: isolated || undefined,
        };
        await createTasksBatch(batch);
        rememberWorkspace(workspacePath.trim());
        setTitle('');
        setPrompt('');
        setUrgent(false);
        setPlanFirst(false);
        setIsolated(false);
        await loadTasks();
        return;
      }

      await createTask({
        title: title.trim() || undefined,
        prompt: prompt.trim(),
        preset: effectivePreset || undefined,
        workspacePath: workspacePath.trim(),
        priority: urgent ? URGENT_PRIORITY : undefined,
        engine,
        planFirst: planFirst || undefined,
        isolated: isolated || undefined,
      });
      // Keep the folder selected — queueing several tasks against one project
      // is the normal case, and re-picking it every time is the annoyance
      // this picker exists to remove.
      rememberWorkspace(workspacePath.trim());
      setTitle('');
      setPrompt('');
      setUrgent(false);
      setPlanFirst(false);
      setIsolated(false);
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      submitInFlight.current = false;
      setSubmitting(false);
    }
  }

  const narrow = useNarrow();
  const hasText = prompt.trim().length > 0;
  const submitDisabled = submitting || checkingEngine || !engines?.[engine]?.ready;

  return (
    <div
      className="flex flex-col gap-3 p-3"
      style={{ border: '1px solid var(--line)', borderRadius: 'var(--r-md)', background: 'var(--surface-1)' }}
    >
      <div className="flex flex-wrap items-start gap-2">
        <label
          className="flex w-full shrink-0 items-center font-bold sm:w-auto"
          style={{ color: 'var(--accent)', minHeight: 36 }}
          htmlFor="task-composer-input"
        >
          &gt; 새 작업
        </label>
        <textarea
          id="task-composer-input"
          ref={promptRef}
          rows={1}
          className="field field-sm min-w-0 flex-[1_1_320px] resize-none"
          placeholder={narrow ? '만들고 싶은 걸 한 줄로 적어주세요' : '만들고 싶은 걸 한 줄로 — 예: 로그인 세션 만료 처리'}
          value={prompt}
          onChange={(e) => {
            setPrompt(e.target.value);
            setScheduledNote(null);
          }}
          onKeyDown={(e) => {
            // Enter hands it over; Shift+Enter adds a line. Not while a Korean
            // word is still being composed — that Enter belongs to the IME.
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
            e.preventDefault();
            void handleAdd();
          }}
          disabled={submitting}
        />
        <WorkspacePicker
          compact
          workspacePath={workspacePath}
          setWorkspacePath={setWorkspacePath}
          workspaces={workspaces}
          workspaceLoadState={workspaceLoadState}
          manualPath={manualPath}
          setManualPath={setManualPath}
          submitting={submitting}
        />
        <button
          type="button"
          className="term-btn"
          onClick={() => setShowOptions((v) => !v)}
          aria-expanded={showOptions}
          aria-controls="task-composer-options"
        >
          옵션
          <span aria-hidden="true">{showOptions ? '▴' : '▾'}</span>
        </button>
        <button
          type="button"
          className="term-btn term-btn-primary ml-auto"
          onClick={() => void handleAdd()}
          disabled={submitDisabled}
          title={
            engines?.[engine]?.ready
              ? `Enter 로 ${scheduling ? '예약해요' : '맡겨요'} (줄바꿈은 Shift + Enter)`
              : '선택한 AI의 로그인을 먼저 확인해 주세요'
          }
        >
          <span aria-hidden="true">⏎</span>
          {submitting ? (scheduling ? '예약하는 중…' : '맡기는 중…') : scheduling ? '예약하기' : '맡기기'}
        </button>
      </div>

      {/* Who picks this up shouldn't be a black box — say it in a sentence, but
          only once there is something to say it about. */}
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
            {!splitLines && lineCount > 1 && ' 줄이 여러 개예요 — 옵션에서 “한 줄에 하나씩”을 켜면 줄마다 따로 맡겨요.'}
          </span>
        </p>
      )}

      {/* A schedule is picked behind 옵션 — say so here too, since 옵션 may be folded. */}
      {scheduling && (
        <p className="flex min-w-0 items-start gap-2 text-[13px] leading-relaxed" style={{ color: 'var(--accent)' }}>
          <span aria-hidden="true">◷</span>
          <span className="min-w-0 break-words">
            {draftHint(schedule)}{' '}
            <button
              type="button"
              className="underline underline-offset-2"
              style={{ color: 'var(--text-3)' }}
              onClick={() => setSchedule({ ...schedule, when: 'now' })}
              disabled={submitting}
            >
              지금 맡기기로 바꾸기
            </button>
          </span>
        </p>
      )}

      {/* The AI can't take work (not installed / not signed in): say so here,
          because the picker that explains it is folded away. */}
      {!checkingEngine && engineBlock !== null && (
        <p className="flex min-w-0 items-start gap-2 text-[13px] leading-relaxed" style={{ color: 'var(--warn)' }} role="status">
          <span aria-hidden="true" className="font-bold">
            !
          </span>
          <span className="min-w-0 break-words">{engineBlock} 옵션에서 로그인 상태를 다시 확인할 수 있어요.</span>
        </p>
      )}

      {showOptions && (
        <div id="task-composer-options" className="anim-rise flex flex-col gap-3">
          <EnginePicker
            engine={engine}
            pickEngine={pickEngine}
            engines={engines}
            checkingEngine={checkingEngine}
            engineError={engineError}
            recheck={recheck}
            submitting={submitting}
          />
          <TaskOptions
            title={title}
            setTitle={setTitle}
            preset={effectivePreset}
            setPreset={setPreset}
            presets={presets}
            urgent={urgent}
            setUrgent={setUrgent}
            planFirst={planFirst}
            setPlanFirst={setPlanFirst}
            isolated={isolated}
            setIsolated={setIsolated}
            splitLines={splitLines}
            setSplitLines={setSplitLines}
            schedule={schedule}
            setSchedule={setSchedule}
            submitting={submitting}
          />
        </div>
      )}

      {(scheduledNote ?? notice) && !error && (
        <p
          className="flex items-start gap-2 p-3 text-[13px]"
          style={{ borderRadius: 'var(--r-md)', background: 'var(--ok-dim)', color: 'var(--ok)' }}
          role="status"
        >
          <span aria-hidden="true">✓</span>
          <span className="min-w-0 break-words">{scheduledNote ?? notice}</span>
        </p>
      )}

      {error && (
        <p
          className="flex items-start gap-2 p-3 text-[13px]"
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
  );
}
