import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { createTask, createTasksBatch, previewPlan, type PlanPreview } from '../../api/client';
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

/**
 * The add-task form. Ordered the way a person thinks about it: what do I want,
 * where does it go, hand it over. Title/team/urgency are real options but
 * nobody needs them on the first try, so they live behind 더보기.
 *
 * `submitting`/`error` are owned by the queue because the rows' follow-up box
 * shares them — one submission in flight at a time, one message line.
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
  /** "한 줄에 하나씩" — split the textarea into one task per line (M15). */
  const [splitLines, setSplitLines] = useState(false);
  /** Title/team/urgency are rarely touched — keep them out of the way. */
  const [showOptions, setShowOptions] = useState(false);

  const lineCount = splitPromptLines(prompt).length;

  const effectivePreset = preset || 'auto';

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
      previewPlan(prompt.trim())
        .then((p) => !cancelled && setPlan(p))
        .catch(() => !cancelled && setPlan(null));
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [prompt, effectivePreset]);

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
    const engineBlock = engineSubmitBlock(checkingEngine, engines?.[engine], engineError);
    if (engineBlock !== null) {
      setError(engineBlock);
      return;
    }
    submitInFlight.current = true;
    setSubmitting(true);
    setError(null);
    try {
      // 한 줄에 하나씩 모드: 여러 개를 한 번에 큐에 넣는다. 제목·긴급은 여러
      // 건에 그대로 복사하면 의미가 흐려지므로 이 모드에서는 쓰지 않는다.
      if (splitLines) {
        const prompts = splitPromptLines(prompt);
        if (prompts.length === 0) {
          setError('내용이 있는 줄이 하나도 없어요.');
          return;
        }
        await createTasksBatch({
          prompts,
          workspacePath: workspacePath.trim(),
          preset: effectivePreset || undefined,
          engine,
        });
        rememberWorkspace(workspacePath.trim());
        setTitle('');
        setPrompt('');
        setUrgent(false);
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
      });
      // Keep the folder selected — queueing several tasks against one project
      // is the normal case, and re-picking it every time is the annoyance
      // this picker exists to remove.
      rememberWorkspace(workspacePath.trim());
      setTitle('');
      setPrompt('');
      setUrgent(false);
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      submitInFlight.current = false;
      setSubmitting(false);
    }
  }

  return (
    <div className="flex flex-col gap-4 p-4" style={{ borderBottom: '1px solid var(--line)' }}>
      <div>
        <label className="mb-2 block h-label" htmlFor="task-composer-input">
          무엇을 만들어 드릴까요?
        </label>
        <textarea
          id="task-composer-input"
          ref={promptRef}
          className="field min-h-[92px] resize-y leading-relaxed"
          placeholder="예) 가계부 앱을 만들어줘. 날짜별로 쓴 돈을 적고, 이번 달 합계를 보여주면 좋겠어."
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            // ⌘/Ctrl+Enter hands it over without reaching for the mouse.
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void handleAdd();
            }
          }}
          disabled={submitting}
        />
        {/* Who picks this up shouldn't be a black box — say it in a sentence.
            Once a plan exists it becomes the useful, concrete line, so give
            it a little more presence than the placeholder hint. */}
        <div className="mt-2 flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <p
            className="flex min-w-0 flex-1 items-start gap-1.5 text-[12.5px] leading-relaxed"
            style={{ color: plan || effectivePreset !== 'auto' ? 'var(--text-2)' : 'var(--text-3)' }}
          >
            <span aria-hidden="true" style={{ opacity: 0.65 }}>
              {splitLines ? '≡' : '›'}
            </span>
            <span>{planHint({ splitLines, lineCount, preset: effectivePreset, plan, engine })}</span>
          </p>

          {/* 밤에 할 일을 여러 개 몰아 넣는 게 이 도구의 실제 사용 패턴이라,
              한 건씩 제출을 반복하지 않도록 줄 단위로 쪼개는 스위치를 둔다. */}
          <label
            className="flex shrink-0 cursor-pointer select-none items-center gap-1.5 text-[12.5px]"
            style={{ color: splitLines ? 'var(--accent-hi)' : 'var(--text-3)' }}
          >
            <input
              type="checkbox"
              className="accent-[var(--accent)]"
              checked={splitLines}
              onChange={(e) => setSplitLines(e.target.checked)}
              disabled={submitting}
            />
            한 줄에 하나씩
          </label>
        </div>
      </div>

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
        engine={engine}
        pickEngine={pickEngine}
        engines={engines}
        checkingEngine={checkingEngine}
        engineError={engineError}
        recheck={recheck}
        submitting={submitting}
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          className="btn-quiet"
          onClick={() => setShowOptions((v) => !v)}
          aria-expanded={showOptions}
        >
          이름·순서·팀 정하기
          <span aria-hidden="true" style={{ opacity: 0.7 }}>
            {showOptions ? '▴' : '▾'}
          </span>
        </button>

        <button
          type="button"
          className="btn-primary shrink-0"
          onClick={handleAdd}
          disabled={submitting || checkingEngine || !engines?.[engine]?.ready}
          title={engines?.[engine]?.ready ? '⌘/Ctrl + Enter 로도 맡길 수 있어요' : '선택한 AI의 로그인을 먼저 확인해 주세요'}
        >
          {submitting ? '맡기는 중…' : '일 맡기기'}
        </button>
      </div>

      {showOptions && (
        <TaskOptions
          title={title}
          setTitle={setTitle}
          preset={effectivePreset}
          setPreset={setPreset}
          presets={presets}
          urgent={urgent}
          setUrgent={setUrgent}
          submitting={submitting}
        />
      )}

      {notice && !error && (
        <p
          className="flex items-start gap-2 p-3 text-[13px]"
          style={{ borderRadius: 'var(--r-md)', background: 'var(--ok-dim)', color: 'var(--ok)' }}
          role="status"
        >
          <span aria-hidden="true">✓</span>
          {notice}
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
          {error}
        </p>
      )}
    </div>
  );
}
