import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { friendlyError } from '../format';
import {
  cancelTask,
  createTask,
  mergeRunPr,
  queueBacklogItem,
  retryTask,
  type AssistantAction,
} from '../api/client';
import { useRunStore, type AskEntry } from '../store/runStore';
import { useShell } from '../store/shellStore';
import { Markdown } from './Markdown';
import { useDrawerMode } from './shell/side/useDrawerMode';

/**
 * Talking to the assistant.
 *
 * The dashboard could show everything and the briefing could summarise it, but
 * neither could answer "왜 3번이 실패했어?" or be told "그럼 알림 기능도 넣어줘".
 * This is that — the thread and the box under it, in the right-hand column
 * (M58) beside who is doing what.
 *
 * Actions the assistant proposes are rendered as buttons, never performed for
 * you. Queueing a task means this machine runs code unattended; that stays a
 * deliberate click, like every other write in this app.
 */

/** The textarea grows to about four lines (4 × 21px + 16px padding + 2px border), then scrolls. */
const INPUT_MAX_PX = 102;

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
      <p className="text-[13px]" style={{ color: 'var(--ok)' }}>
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

  // Sits inside the assistant's bubble (--surface-3), so the card is the darker
  // inset: it reads as a thing in the message, not a second message.
  return (
    <div
      className="px-3 py-3"
      style={{
        borderRadius: 'var(--r-md)',
        border: `1px solid ${leavesTheMachine ? 'var(--warn)' : 'var(--line-strong)'}`,
        background: leavesTheMachine ? 'var(--warn-surface)' : 'var(--surface-1)',
      }}
    >
      <p
        className="text-[13px] font-medium"
        style={{ color: leavesTheMachine ? 'var(--warn)' : 'var(--text-3)' }}
      >
        {action.kind === 'queue'
          ? '팀에게 이렇게 전달돼요'
          : leavesTheMachine
            ? '되돌리기 어려운 작업이에요'
            : '이걸 하게 돼요'}
      </p>

      <p
        className="mt-1 whitespace-pre-wrap text-[13px] leading-relaxed [overflow-wrap:anywhere]"
        style={{
          color: 'var(--text-2)',
          ...(quoted ? { borderLeft: '2px solid var(--accent-ring)', paddingLeft: 8 } : null),
        }}
      >
        {action.detail}
      </p>

      <button
        type="button"
        className="btn-primary mt-2 w-full px-3 text-center text-[13px]"
        onClick={onRun}
        disabled={disabled}
        aria-busy={busy}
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
        text: `그건 못 했어요. ${friendlyError(err, '잠시 뒤에 다시 해 볼게요.')}`,
      });
    } finally {
      setBusy(null);
    }
  }

  if (entry.role === 'you') {
    return (
      <div className="anim-rise flex justify-end">
        <p className="jarvis-you max-w-[85%] whitespace-pre-wrap text-[14px] leading-relaxed [overflow-wrap:anywhere]">
          {entry.text}
        </p>
      </div>
    );
  }

  // A bubble, as the owner's is — the column is too narrow for a name tag and an
  // avatar beside every line, and "who is talking" is already said by the side.
  return (
    <div className="anim-rise flex justify-start">
      <div
        className="min-w-0 max-w-[92%] px-3 py-2 text-[14px] leading-relaxed [overflow-wrap:anywhere]"
        style={{ background: 'var(--surface-3)', color: 'var(--text-1)', borderRadius: '12px 12px 12px 2px' }}
      >
        {/* Rendered like the team's reports (M47) — answers come back with
            **bold** and lists, which printed as literal asterisks. */}
        {entry.pending ? (
          <p className="animate-pulse" style={{ color: 'var(--text-3)' }}>
            {entry.text}
          </p>
        ) : (
          <Markdown text={entry.text} />
        )}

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
  );
}

/** The box at the bottom of the column: a labelled textarea that grows, and its send button. */
export function AskBar() {
  const sendAsk = useRunStore((s) => s.sendAsk);
  const sending = useRunStore((s) => s.asking);
  const askDraft = useRunStore((s) => s.askDraft);
  const setAskDraft = useRunStore((s) => s.setAskDraft);
  const sideOpen = useShell((s) => s.sideOpen);
  const setSideOpen = useShell((s) => s.setSideOpen);
  const drawer = useDrawerMode();
  const [text, setText] = useState('');
  const [wantFocus, setWantFocus] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Somewhere else wants a question typed but not sent — the suggestions in
  // the empty thread, or a row elsewhere. "Put this in the box" is a different
  // gesture from "ask this", and the owner still reads it before sending. If
  // the column is a drawer that is shut, the draft would land where nobody can
  // see it, so it opens.
  useEffect(() => {
    if (askDraft == null) return;
    setText(askDraft);
    setAskDraft(null);
    if (drawer) setSideOpen(true);
    setWantFocus(true);
  }, [askDraft, setAskDraft, drawer, setSideOpen]);

  // Focus waits for the drawer to be open: a hidden box cannot take it.
  useEffect(() => {
    const el = inputRef.current;
    if (!wantFocus || !el || (drawer && !sideOpen)) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    setWantFocus(false);
  }, [wantFocus, drawer, sideOpen]);

  // Grow with the text up to ~4 lines. Reset first, or it could never shrink.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    // scrollHeight leaves the border out, and the box includes it.
    const border = el.offsetHeight - el.clientHeight;
    el.style.height = `${Math.min(el.scrollHeight + border, INPUT_MAX_PX)}px`;
  }, [text]);

  async function send(message: string) {
    if (!message.trim() || sending) return;
    setText('');
    await sendAsk(message);
  }

  return (
    <div className="flex flex-col gap-2 px-4 pb-3 pt-3" style={{ borderTop: '1px solid var(--line)' }}>
      <label htmlFor="side-ask-input" className="text-[13px] font-medium" style={{ color: 'var(--text-2)' }}>
        비서에게 말하기
      </label>
      <div className="flex items-end gap-2">
        <textarea
          id="side-ask-input"
          ref={inputRef}
          className="field jarvis-input min-h-[40px] min-w-0 flex-1 resize-none overflow-y-auto py-2"
          style={{ maxHeight: INPUT_MAX_PX }}
          placeholder="예) 왜 실패했어?"
          value={text}
          rows={1}
          aria-describedby="side-ask-hint"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // Enter sends; Shift+Enter is a newline, as in every chat box. While
            // Korean is still being composed, Enter only confirms the syllable —
            // sending then would cut the last character off.
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send(text);
            }
          }}
        />
        <button
          type="button"
          className="btn-primary shrink-0 px-4 py-2"
          onClick={() => void send(text)}
          disabled={sending || !text.trim()}
        >
          보내기
        </button>
      </div>
      <p id="side-ask-hint" className="text-[13px]" style={{ color: 'var(--text-3)' }}>
        Enter로 보내고, Shift+Enter로 줄을 바꿔요
      </p>
    </div>
  );
}
