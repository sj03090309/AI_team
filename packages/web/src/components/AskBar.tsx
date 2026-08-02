import { useEffect, useRef, useState } from 'react';
import {
  askAssistant,
  cancelTask,
  createTask,
  mergeRunPr,
  queueBacklogItem,
  retryTask,
  type AssistantAction,
  type AskTurn,
} from '../api/client';
import { useRunStore, type AskEntry } from '../store/runStore';
import { AssistantCore, useCoreState } from './AssistantCore';

/**
 * Talking to the assistant.
 *
 * The dashboard could show everything and the briefing could summarise it, but
 * neither could answer "왜 3번이 실패했어?" or be told "그럼 알림 기능도 넣어줘".
 * This is that — and it lives inside the team chat rather than in a box of its
 * own, so there is one place where work is reported and one place to ask about
 * it.
 *
 * Actions the assistant proposes are rendered as buttons, never performed for
 * you. Queueing a task means this machine runs code unattended; that stays a
 * deliberate click, like every other write in this app.
 */

const SUGGESTIONS = ['지금 상황 어때?', '뭘 봐줘야 해?', '어제 뭐 했어?'];

/**
 * One proposal, showing what it does before it is clicked (M21).
 *
 * The button used to be the whole card: "aiteam에 맡기기", with the instruction
 * that would actually be handed to the team hidden in a `title` tooltip nobody
 * reads. That made this the softest spot in the assistant. The folder is
 * checked against folders the owner really uses, but the *instruction* is
 * whatever the model wrote, and the model reads lessons, backlog notes and
 * failure reasons — all written by agents out of whatever sat inside some
 * repository. A poisoned line can therefore reach a legitimate folder with an
 * illegitimate payload, and the owner clicks it because it is their assistant
 * asking.
 *
 * So the payload is on screen, verbatim, framed as a quote rather than as
 * chrome: it is the model's words, not the app's. Reading it is now the
 * default rather than an extra step, which is the only thing that makes the
 * click meaningful.
 */
function ProposalCard({
  action,
  done,
  busy,
  disabled,
  onRun,
}: {
  action: AssistantAction;
  done: boolean;
  busy: boolean;
  disabled: boolean;
  onRun: () => void;
}) {
  if (done) {
    return (
      <p className="text-[12.5px]" style={{ color: 'var(--ok)' }}>
        ✓ {action.label} — 처리했어요
      </p>
    );
  }

  // A queue payload is the model's own words verbatim; a promote preview is
  // the team's. Both get quoted rather than presented as the app speaking.
  const quoted = action.kind === 'queue' || action.kind === 'promote';
  // Merging pushes commits onto the branch the owner shares with everyone
  // else. Every other proposal here stays inside this machine and can be
  // undone by queueing something else; this one leaves and does not come back,
  // so it says so before it is pressed rather than after.
  const leavesTheMachine = action.kind === 'merge';

  return (
    <div
      className="px-3 py-2.5"
      style={{
        borderRadius: 'var(--r-sm)',
        border: `1px solid ${leavesTheMachine ? 'var(--warn)' : 'var(--line)'}`,
        background: leavesTheMachine ? 'var(--warn-dim)' : 'var(--surface-1)',
      }}
    >
      <p
        className="text-[11.5px] font-medium"
        style={{ color: leavesTheMachine ? 'var(--warn)' : 'var(--text-3)' }}
      >
        {action.kind === 'queue'
          ? '팀에게 이렇게 전달돼요'
          : leavesTheMachine
            ? '되돌리기 어려운 작업이에요'
            : '이걸 하게 돼요'}
      </p>

      <p
        className="mt-1 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed"
        style={{
          color: 'var(--text-2)',
          ...(quoted ? { borderLeft: '2px solid var(--accent-ring)', paddingLeft: 8 } : null),
        }}
      >
        {action.detail}
      </p>

      <button
        type="button"
        className="btn-primary mt-2.5 px-3 py-1.5 text-[13px]"
        style={{ minHeight: 32 }}
        onClick={onRun}
        disabled={disabled}
      >
        {busy ? '…' : action.label}
      </button>
    </div>
  );
}

/** One turn in the thread — the owner's on the right, the assistant's on the left. */
export function AskMessage({ entry }: { entry: AskEntry }) {
  const loadTasks = useRunStore((s) => s.loadTasks);
  const appendAsk = useRunStore((s) => s.appendAsk);
  const coreState = useCoreState();
  const [busy, setBusy] = useState<number | null>(null);
  const [doneIdx, setDoneIdx] = useState<Set<number>>(new Set());

  async function run(action: AssistantAction, index: number) {
    setBusy(index);
    try {
      if (action.kind === 'queue' && action.workspacePath && action.prompt) {
        await createTask({ prompt: action.prompt, workspacePath: action.workspacePath });
      } else if (action.kind === 'retry' && action.taskId) {
        await retryTask(action.taskId);
      } else if (action.kind === 'cancel' && action.taskId) {
        await cancelTask(action.taskId);
      } else if (action.kind === 'merge' && action.runId) {
        await mergeRunPr(action.runId);
      } else if (action.kind === 'promote' && action.backlogItemId) {
        await queueBacklogItem(action.backlogItemId);
      }
      setDoneIdx((prev) => new Set(prev).add(index));
      await loadTasks();
    } catch (err) {
      appendAsk({
        id: crypto.randomUUID(),
        at: new Date().toISOString(),
        role: 'assistant',
        text: `그건 못 했어요: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setBusy(null);
    }
  }

  if (entry.role === 'you') {
    return (
      <div className="anim-rise flex justify-end">
        <p className="jarvis-you max-w-[85%] whitespace-pre-wrap break-words text-[13.5px] leading-relaxed">
          {entry.text}
        </p>
      </div>
    );
  }

  return (
    <div className="anim-rise flex gap-2.5">
      {/* The same core as the header, small. One presence in two places reads
          as the assistant being here; two different marks read as two things. */}
      <span className="mt-0.5 shrink-0">
        <AssistantCore size={28} state={coreState} decorative />
      </span>
      <div className="min-w-0 flex-1">
        <p
          className="text-[11px] font-semibold"
          style={{ color: 'var(--jarvis)', letterSpacing: '0.08em' }}
        >
          비서
        </p>
        {/* A bracketed rail, not a bubble. The team speaks in bubbles; a bubble
            here would make the assistant look like a tenth teammate, which is
            the one thing it is not. */}
        <div className={`jarvis-say mt-1.5 ${entry.pending ? 'jarvis-thinking' : ''}`}>
          <p
            className="whitespace-pre-wrap break-words text-[13.5px] leading-relaxed"
            style={{ color: entry.pending ? 'var(--text-3)' : 'var(--text-2)' }}
          >
            {entry.text}
          </p>

          {/* Proposals. Each shows what it will do *before* it is clicked —
              see ProposalCard. Once it has happened it stops being a button. */}
          {entry.actions && entry.actions.length > 0 && (
            <div className="mt-3 flex flex-col gap-2">
              {entry.actions.map((a, i) => (
                <ProposalCard
                  key={i}
                  action={a}
                  done={doneIdx.has(i)}
                  busy={busy === i}
                  disabled={busy !== null}
                  onRun={() => run(a, i)}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** The input pinned to the bottom of the chat column. */
export function AskBar() {
  const askLog = useRunStore((s) => s.askLog);
  const appendAsk = useRunStore((s) => s.appendAsk);
  const resolveAsk = useRunStore((s) => s.resolveAsk);
  const askDraft = useRunStore((s) => s.askDraft);
  const setAskDraft = useRunStore((s) => s.setAskDraft);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // The briefing hands a question over here rather than sending it (M25). The
  // owner sees what is about to be asked and can change it — a report that
  // silently spends a model call on their behalf would be a different, worse
  // thing than a report with a shortcut on it.
  useEffect(() => {
    if (askDraft == null) return;
    setText(askDraft);
    setAskDraft(null);
    inputRef.current?.focus();
  }, [askDraft, setAskDraft]);

  async function send(message: string) {
    const msg = message.trim();
    if (!msg || sending) return;

    // The thread the model sees is what was already answered — the turn being
    // typed is passed separately, so it can't appear twice.
    const history: AskTurn[] = askLog
      .filter((e) => !e.pending)
      .map((e) => ({ role: e.role, text: e.text }));

    appendAsk({ id: crypto.randomUUID(), at: new Date().toISOString(), role: 'you', text: msg });
    setText('');
    setSending(true);

    const placeholderId = crypto.randomUUID();
    appendAsk({
      id: placeholderId,
      at: new Date().toISOString(),
      role: 'assistant',
      text: '생각하는 중…',
      pending: true,
    });

    try {
      const reply = await askAssistant(msg, history);
      resolveAsk(placeholderId, reply.text, reply.actions);
    } catch (err) {
      resolveAsk(
        placeholderId,
        `답을 가져오지 못했어요: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="flex flex-col gap-2 px-4 py-3" style={{ borderTop: '1px solid var(--line)' }}>
      {/* Openers, only before the first question — after that they are clutter
          in a conversation that already has direction. */}
      {askLog.length === 0 && (
        <div className="flex flex-wrap gap-1.5">
          {SUGGESTIONS.map((s) => (
            <button
              key={s}
              type="button"
              className="chip"
              onClick={() => void send(s)}
              disabled={sending}
            >
              {s}
            </button>
          ))}
        </div>
      )}

      <div className="flex items-end gap-2">
        {/* Decorative caret. The affordance is the field and its placeholder —
            this just marks the line as the one you speak into. */}
        <span className="jarvis-caret pb-2.5 text-[14px] leading-none" aria-hidden="true">
          &gt;
        </span>
        <textarea
          ref={inputRef}
          className="field jarvis-input max-h-[120px] min-h-[40px] flex-1 resize-none py-2 text-[13.5px]"
          placeholder="물어보거나 시켜보세요 — 예) 왜 실패했어?"
          value={text}
          rows={1}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // Enter sends; Shift+Enter is a newline, as in every chat box.
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send(text);
            }
          }}
          disabled={sending}
        />
        <button
          type="button"
          className="shrink-0 px-3.5 text-[13px] font-medium"
          style={{
            minHeight: 40,
            borderRadius: 'var(--r-sm)',
            border: '1px solid var(--jarvis-ring)',
            background: 'var(--jarvis-dim)',
            color: 'var(--jarvis)',
            opacity: sending || !text.trim() ? 0.45 : 1,
          }}
          onClick={() => void send(text)}
          disabled={sending || !text.trim()}
        >
          {sending ? '…' : '보내기'}
        </button>
      </div>
    </div>
  );
}
