import { useState } from 'react';
import {
  askAssistant,
  cancelTask,
  createTask,
  retryTask,
  type AssistantAction,
  type AskTurn,
} from '../api/client';
import { useRunStore, type AskEntry } from '../store/runStore';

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
        <p
          className="max-w-[85%] whitespace-pre-wrap break-words px-3.5 py-2.5 text-[13.5px] leading-relaxed"
          style={{
            borderRadius: 'var(--r-md)',
            borderBottomRightRadius: 'var(--r-sm)',
            background: 'var(--accent-dim)',
            border: '1px solid var(--accent-ring)',
            color: 'var(--text-1)',
          }}
        >
          {entry.text}
        </p>
      </div>
    );
  }

  return (
    <div className="anim-rise flex gap-2.5">
      <span
        className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[12px]"
        style={{
          background: 'linear-gradient(160deg, var(--accent-hi), var(--accent))',
          boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.3)',
        }}
        aria-hidden="true"
      >
        ◆
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-semibold" style={{ color: 'var(--text-1)' }}>
          비서
        </p>
        <div
          className="mt-1.5 px-3.5 py-3"
          style={{
            borderRadius: 'var(--r-md)',
            borderTopLeftRadius: 'var(--r-sm)',
            border: '1px solid var(--line)',
            background: 'var(--surface-2)',
          }}
        >
          <p
            className="whitespace-pre-wrap break-words text-[13.5px] leading-relaxed"
            style={{ color: entry.pending ? 'var(--text-3)' : 'var(--text-2)' }}
          >
            {entry.text}
          </p>

          {/* Proposals. The label says what will happen, and once it has
              happened the button stops being a button. */}
          {entry.actions && entry.actions.length > 0 && (
            <div className="mt-2.5 flex flex-wrap gap-2">
              {entry.actions.map((a, i) =>
                doneIdx.has(i) ? (
                  <span key={i} className="text-[12.5px]" style={{ color: 'var(--ok)' }}>
                    ✓ {a.label} 완료
                  </span>
                ) : (
                  <button
                    key={i}
                    type="button"
                    className="btn-primary px-3 py-1.5 text-[13px]"
                    style={{ minHeight: 32 }}
                    onClick={() => run(a, i)}
                    disabled={busy !== null}
                    title={
                      a.kind === 'queue'
                        ? a.prompt
                        : a.kind === 'cancel'
                          ? '지금 하는 일을 멈춰요'
                          : '멈춘 지점부터 이어서 다시 해요'
                    }
                  >
                    {busy === i ? '…' : a.label}
                  </button>
                ),
              )}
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
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);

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
      replacePending(placeholderId, reply.text, reply.actions);
    } catch (err) {
      replacePending(
        placeholderId,
        `답을 가져오지 못했어요: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setSending(false);
    }
  }

  /** Swaps the "생각하는 중" bubble for the real answer, in place. */
  function replacePending(id: string, answer: string, actions?: AssistantAction[]) {
    useRunStore.setState((st) => ({
      askLog: st.askLog.map((e) =>
        e.id === id ? { ...e, text: answer, actions, pending: false } : e,
      ),
    }));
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
        <textarea
          className="field max-h-[120px] min-h-[40px] flex-1 resize-none py-2 text-[13.5px]"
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
          className="btn-primary shrink-0 px-3.5"
          style={{ minHeight: 40 }}
          onClick={() => void send(text)}
          disabled={sending || !text.trim()}
        >
          {sending ? '…' : '보내기'}
        </button>
      </div>
    </div>
  );
}
