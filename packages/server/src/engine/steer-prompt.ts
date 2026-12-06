import type { SteerNote, WsEvent } from '@aiteam/shared';
import { consumeSteerNotes, listNotesConsumedByStage } from '../db/steer.js';

/** The heading the agent sees — kept as one constant so the section is easy to find in a prompt dump. */
export const STEER_HEADING = '## 사장님이 실행 중에 덧붙인 지시';

/**
 * The prompt section for a stage that received owner notes (M55 ③). Empty
 * string when there are none, so callers can append it unconditionally.
 */
export function renderSteerSection(notes: SteerNote[]): string {
  if (notes.length === 0) return '';
  const lines = notes.map((n) => `- ${n.text.trim().replace(/\n/g, '\n  ')}`);
  return [
    STEER_HEADING,
    '이 작업이 진행되는 동안 사장님이 직접 덧붙인 지시예요. 원래 요청과 부딪치면 이 지시를 따르세요.',
    ...lines,
  ].join('\n');
}

/**
 * Adds the owner's notes to a stage's prompt. Called right before the stage's
 * agent call.
 *
 * - Notes still waiting are handed to this stage: marked consumed with its name
 *   and announced with a `steer-consumed` event.
 * - Notes an earlier attempt of THIS stage already received are included again
 *   (no new event). A stage that was cut short by a rate limit and picks up
 *   after the sleep, or a rework pass, would otherwise lose an instruction the
 *   owner gave it.
 *
 * Never throws: a broken notes table must not stop a stage, so on failure the
 * prompt goes out unchanged and the reason goes to the log.
 */
export function applySteerNotes(params: {
  runId: string;
  stage: string;
  promptText: string;
  emit?: (event: WsEvent) => void;
}): string {
  const { runId, stage, promptText, emit } = params;
  try {
    const before = listNotesConsumedByStage(runId, stage);
    const fresh = consumeSteerNotes(runId, stage);
    const section = renderSteerSection([...before, ...fresh]);
    // After the section is built: an announcement that fails must not take the
    // notes (already marked consumed) out of the prompt.
    for (const note of fresh) emit?.({ type: 'steer-consumed', runId, noteId: note.id, stage });
    return section ? `${promptText}\n\n${section}` : promptText;
  } catch (err) {
    console.warn(`[steer] 끼어들기 메모를 프롬프트에 넣지 못했어요 (${err instanceof Error ? err.message : String(err)})`);
    return promptText;
  }
}
