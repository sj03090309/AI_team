import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ImageMediaType, SteerNote, WsEvent } from '@aiteam/shared';
import type { StageImage } from '../attachments/index.js';
import { consumeSteerNotes } from '../db/steer.js';
import { renderSteerSection } from './steer-prompt.js';

/**
 * M59: talking to a Claude stage while it works.
 *
 * A stage used to get its prompt as one string, which the SDK sends and then
 * closes — nothing the owner wrote afterwards could reach it, and a run with a
 * single stage never received a note at all. In streaming-input mode the
 * prompt is an async stream of user messages instead: the first one is the
 * stage prompt, and a note the owner sends later is one more message in the
 * same session. Claude Code folds a message that arrives mid-turn into the
 * running turn between tool calls, the way typing into Claude Code while it
 * works does.
 *
 * The stream must end, or the session never does: runClaudeStage closes it as
 * soon as a turn ends with nothing more queued (see the result handling
 * there). From then on notes wait for the next stage as before.
 */

export class StageInput implements AsyncIterable<SDKUserMessage> {
  private readonly queue: SDKUserMessage[] = [];
  private done = false;
  private wake: (() => void) | null = null;

  /**
   * Queues a user message. `live` marks a note sent while the stage works:
   * delivered as written (no `@file` expansion or slash commands from the
   * owner's text) and folded into the running turn. False once closed.
   */
  push(text: string, opts: { live?: boolean; images?: readonly StageImageBlock[] } = {}): boolean {
    if (this.done) return false;
    this.queue.push({
      type: 'user',
      // Pictures first, then the words that talk about them (M59 사진 첨부).
      message: { role: 'user', content: [...(opts.images ?? []), { type: 'text', text }] },
      parent_tool_use_id: null,
      ...(opts.live ? { priority: 'next' as const, client_composed: true as const, uuid: randomUUID() } : {}),
    });
    this.notify();
    return true;
  }

  /** Ends the stream: what is already queued still goes, nothing new is taken. */
  close(): void {
    if (this.done) return;
    this.done = true;
    this.notify();
  }

  get closed(): boolean {
    return this.done;
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      while (this.queue.length > 0) yield this.queue.shift()!;
      if (this.done) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }
}

/** One attached picture as a content block of the stage's first message. */
export interface StageImageBlock {
  type: 'image';
  source: { type: 'base64'; media_type: ImageMediaType; data: string };
}

/**
 * Reads a stage's pictures into content blocks (M59). A file that has gone
 * missing is left out and counted — the stage still runs on the words.
 */
export function stageImageBlocks(images: readonly StageImage[] | undefined): { blocks: StageImageBlock[]; missing: number } {
  const blocks: StageImageBlock[] = [];
  let missing = 0;
  for (const image of images ?? []) {
    try {
      const data = readFileSync(image.path).toString('base64');
      blocks.push({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data } });
    } catch (err) {
      missing += 1;
      console.warn(`[engine] 첨부 사진을 읽지 못해 빼고 보내요 (${image.path}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { blocks, missing };
}

/** What a stage that is already working reads when the owner adds a note. */
export function renderLiveSteerMessage(notes: SteerNote[]): string {
  return [
    renderSteerSection(notes),
    '지금 하던 일에 바로 반영하세요. 따로 답할 필요는 없고, 마지막 보고에 어떻게 반영했는지 한 줄로 적어 주세요.',
  ].join('\n');
}

/** Hands every waiting note to the running stage; returns how many went in. */
export type LiveSteerDeliver = () => number;

/**
 * The delivery for one running stage: takes the run's waiting notes (marked
 * consumed by this stage, live), puts them into the session as one message and
 * announces each. Once the stage's input is closed it takes nothing — the
 * notes stay waiting for the next stage.
 */
export function liveSteerDeliverer(p: {
  runId: string;
  stage: string;
  input: StageInput;
  emit?: (event: WsEvent) => void;
  /** Test/fake-engine hook: the notes that just went in. */
  onNotes?: (notes: SteerNote[]) => void;
}): LiveSteerDeliver {
  return () => {
    if (p.input.closed) return 0;
    const notes = consumeSteerNotes(p.runId, p.stage, { live: true });
    if (notes.length === 0) return 0;
    p.input.push(renderLiveSteerMessage(notes), { live: true });
    p.onNotes?.(notes);
    for (const note of notes) {
      try {
        p.emit?.({ type: 'steer-consumed', runId: p.runId, noteId: note.id, stage: p.stage, live: true });
      } catch (err) {
        console.warn(`[steer] 전달 알림을 보내지 못했어요 (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    return notes.length;
  };
}

/**
 * Runs with a stage that can take a note right now, keyed by runId. In memory
 * for the same reason as engine/cancellation.ts: one process runs every stage,
 * and a restart ends every session anyway.
 */
const liveStages = new Map<string, LiveSteerDeliver>();

/** Opens the run's live channel. Returns the close function, which only closes it if it is still this one. */
export function openLiveSteer(runId: string, deliver: LiveSteerDeliver): () => void {
  liveStages.set(runId, deliver);
  return () => {
    if (liveStages.get(runId) === deliver) liveStages.delete(runId);
  };
}

export function hasLiveSteer(runId: string): boolean {
  return liveStages.has(runId);
}

/**
 * Called right after a note is saved: when a stage of the run is running and
 * can take it, it goes in now. Returns how many notes went in (0 = it waits
 * for the next stage). Never throws — a failed hand-over leaves the note
 * waiting, which is the old behaviour, not an error.
 */
export function deliverSteerNow(runId: string): number {
  const deliver = liveStages.get(runId);
  if (!deliver) return 0;
  try {
    return deliver();
  } catch (err) {
    console.warn(`[steer] 실행 중인 단계에 메모를 넣지 못했어요 (${err instanceof Error ? err.message : String(err)})`);
    return 0;
  }
}
