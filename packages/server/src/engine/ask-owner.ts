import { randomUUID } from 'node:crypto';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { stageKo, type OwnerQuestion, type Task, type WsEvent } from '@aiteam/shared';
import { getQuestion, insertQuestion, listOpenQuestionRows, resolveQuestion } from '../db/questions.js';
import { getTaskByRunId } from '../db/tasks.js';
import { notifyOwner } from '../notify/owner.js';

/**
 * M59 질문 카드: the `ask_owner` tool a Claude stage can call.
 *
 * Unattended was the rule because nobody could answer — so every open
 * decision became a silent guess. This keeps the run from ever blocking while
 * still giving the owner a say when they are around: the question is stored,
 * pushed to the dashboard and the phone, and the teammate waits a few minutes
 * (default 5 — longer and the prompt cache goes cold). No answer by then and
 * it goes on with the default it proposed, recorded as an assumption ('가정')
 * the owner can read afterwards. The stage's own clock is held while it waits.
 *
 * In-process MCP (createSdkMcpServer): the handler runs inside this server, so
 * it can wait on an HTTP answer without any extra plumbing. Claude only —
 * Codex keeps the plain unattended rule.
 */

export const ASK_SERVER_NAME = 'aiteam';
export const ASK_TOOL_NAME = 'ask_owner';
/** The name Claude Code gives the tool (mcp__<server>__<tool>) — what the permission guard sees. */
export const ASK_TOOL_ID = `mcp__${ASK_SERVER_NAME}__${ASK_TOOL_NAME}`;
/** Questions one stage may ask. Past this it decides on its own. */
export const ASK_MAX_PER_STAGE = 2;

const DEFAULT_WAIT_SEC = 300;
const MAX_WAIT_SEC = 3600;
const QUESTION_MAX_CHARS = 600;
const DEFAULT_MAX_CHARS = 300;
const WHY_MAX_CHARS = 300;
const OPTION_MAX_CHARS = 80;
const OPTIONS_MAX = 4;

/** AITEAM_ASK_OWNER=0 takes the tool away (stages go back to the plain unattended rule). */
export function askOwnerEnabled(): boolean {
  return process.env.AITEAM_ASK_OWNER !== '0';
}

/** How long a question waits for the owner. AITEAM_ASK_WAIT_SEC overrides the 5-minute default (max an hour). */
export function askWaitMs(): number {
  const raw = Number(process.env.AITEAM_ASK_WAIT_SEC ?? DEFAULT_WAIT_SEC);
  const sec = Number.isFinite(raw) && raw > 0 ? Math.min(raw, MAX_WAIT_SEC) : DEFAULT_WAIT_SEC;
  return Math.max(100, Math.round(sec * 1000));
}

/** "5분", or "30초" for the short waits tests and impatient owners set. */
export function waitLabel(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)}분` : `${Math.max(1, Math.round(ms / 1000))}초`;
}

export interface AskRequest {
  question: string;
  options?: string[];
  defaultAnswer: string;
  why?: string;
}

export type AskOutcome =
  | { kind: 'answered'; answer: string; question: OwnerQuestion }
  | { kind: 'assumed'; answer: string; question: OwnerQuestion }
  | { kind: 'cancelled' }
  | { kind: 'refused'; reason: 'limit' | 'invalid' | 'closed' | 'error' };

type Settle = (status: 'answered' | 'assumed' | 'cancelled', answer: string | null) => OwnerQuestion | undefined;

/** Questions a stage is waiting on right now: question id → how to settle it. */
const waiters = new Map<string, Settle>();

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** The request as it will be stored and shown, or null when there is nothing to ask. */
export function cleanAskRequest(req: AskRequest): Required<Omit<AskRequest, 'why'>> & { why: string | null } | null {
  const question = clip(String(req.question ?? ''), QUESTION_MAX_CHARS);
  const defaultAnswer = clip(String(req.defaultAnswer ?? ''), DEFAULT_MAX_CHARS);
  if (!question || !defaultAnswer) return null;
  const options: string[] = [];
  for (const raw of Array.isArray(req.options) ? req.options : []) {
    const option = clip(String(raw ?? '').replace(/\s+/g, ' '), OPTION_MAX_CHARS);
    if (option && !options.includes(option)) options.push(option);
    if (options.length >= OPTIONS_MAX) break;
  }
  const why = clip(String(req.why ?? ''), WHY_MAX_CHARS);
  return { question, options, defaultAnswer, why: why || null };
}

function taskLabel(task: Task | undefined): string {
  if (!task) return '나의 AI 개발팀';
  const raw = task.title?.trim() || task.prompt.split('\n')[0];
  return raw.length > 40 ? `${raw.slice(0, 39)}…` : raw;
}

export interface AskSessionContext {
  runId: string;
  stage: string;
  role: string;
  emit?: (event: WsEvent) => void;
  /** Called when a wait starts and ends — the stage timer holds in between. */
  onWaitStart?: () => void;
  onWaitEnd?: () => void;
  /** Overrides askWaitMs() for this stage. */
  waitMs?: number;
}

export interface AskSession {
  ask(req: AskRequest, signal?: AbortSignal): Promise<AskOutcome>;
  /** The stage is over: withdraw whatever it is still waiting on. */
  dispose(): void;
  readonly asked: number;
}

function safeEmit(emit: AskSessionContext['emit'], event: WsEvent): void {
  try {
    emit?.(event);
  } catch (err) {
    console.warn(`[ask] 질문 알림을 보내지 못했어요 (${err instanceof Error ? err.message : String(err)})`);
  }
}

/** One stage's questions: the per-stage cap, and withdrawing what is left when the stage ends. */
export function createAskSession(ctx: AskSessionContext): AskSession {
  let asked = 0;
  let disposed = false;
  const mine = new Set<string>();

  async function ask(req: AskRequest, signal?: AbortSignal): Promise<AskOutcome> {
    if (disposed) return { kind: 'refused', reason: 'closed' };
    const clean = cleanAskRequest(req);
    if (!clean) return { kind: 'refused', reason: 'invalid' };
    if (asked >= ASK_MAX_PER_STAGE) return { kind: 'refused', reason: 'limit' };
    asked += 1;

    const waitMs = ctx.waitMs ?? askWaitMs();
    const createdAt = new Date();
    let task: Task | undefined;
    try {
      task = getTaskByRunId(ctx.runId);
    } catch {
      task = undefined;
    }
    const row = insertQuestion({
      id: randomUUID(),
      runId: ctx.runId,
      taskId: task?.id ?? null,
      stage: ctx.stage,
      role: ctx.role,
      question: clean.question,
      options: clean.options,
      defaultAnswer: clean.defaultAnswer,
      why: clean.why,
      createdAt: createdAt.toISOString(),
      deadlineAt: new Date(createdAt.getTime() + waitMs).toISOString(),
    });

    return new Promise<AskOutcome>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => settle('cancelled', null);
      const settle: Settle = (status, answer) => {
        if (settled) return undefined;
        settled = true;
        clearTimeout(timer);
        waiters.delete(row.id);
        mine.delete(row.id);
        signal?.removeEventListener('abort', onAbort);
        let final: OwnerQuestion = row;
        try {
          final = resolveQuestion(row.id, status, answer) ?? getQuestion(row.id) ?? row;
        } catch (err) {
          console.warn(`[ask] 질문 결과를 저장하지 못했어요 (${err instanceof Error ? err.message : String(err)})`);
        }
        safeEmit(ctx.emit, { type: 'question-resolved', question: final });
        ctx.onWaitEnd?.();
        resolve(
          status === 'cancelled'
            ? { kind: 'cancelled' }
            : { kind: status, answer: answer ?? clean.defaultAnswer, question: final },
        );
        return final;
      };

      waiters.set(row.id, settle);
      mine.add(row.id);
      ctx.onWaitStart?.();
      // Not unref'd: the stage is awaiting this, and in a test nothing else may be keeping the process up.
      timer = setTimeout(() => settle('assumed', clean.defaultAnswer), waitMs);

      safeEmit(ctx.emit, { type: 'question-asked', question: row });
      notifyOwner(
        'question',
        taskLabel(task),
        `${stageKo(ctx.role)}의 질문: ${clean.question}\n${waitLabel(waitMs)} 안에 답이 없으면 「${clean.defaultAnswer}」 그대로 진행해요`,
        { sound: true, taskId: task?.id ?? null },
      );

      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  return {
    ask,
    dispose() {
      disposed = true;
      for (const id of [...mine]) waiters.get(id)?.('cancelled', null);
    },
    get asked() {
      return asked;
    },
  };
}

export type AnswerResult =
  | { ok: true; question: OwnerQuestion }
  | { ok: false; reason: 'unknown' }
  | { ok: false; reason: 'closed'; question: OwnerQuestion };

/** The owner's answer (POST /api/questions/:id/answer). Only a question someone still waits on takes one. */
export function answerQuestion(id: string, answer: string): AnswerResult {
  const settle = waiters.get(id);
  if (settle) {
    const question = settle('answered', answer);
    if (question) return { ok: true, question };
  }
  const stored = getQuestion(id);
  if (!stored) return { ok: false, reason: 'unknown' };
  // Open in the table but nobody waits (the server restarted mid-question): close it for good.
  if (stored.status === 'open') return { ok: false, reason: 'closed', question: resolveQuestion(id, 'cancelled', null) ?? stored };
  return { ok: false, reason: 'closed', question: stored };
}

/**
 * Questions waiting for the owner right now. A row left 'open' by a server
 * that stopped mid-question has nobody waiting on it any more — it is closed
 * here, so it never shows as a card that cannot be answered.
 */
export function listOpenQuestions(): OwnerQuestion[] {
  const open: OwnerQuestion[] = [];
  for (const q of listOpenQuestionRows()) {
    if (waiters.has(q.id)) open.push(q);
    else resolveQuestion(q.id, 'cancelled', null);
  }
  return open;
}

/** What the teammate reads back from the tool. Model-facing, so plain and directive. */
export function askResultText(outcome: AskOutcome, waitMs: number): string {
  switch (outcome.kind) {
    case 'answered':
      return [
        `The owner answered: "${outcome.answer}"`,
        "Follow this answer. Mention it in your final report as the owner's decision.",
      ].join('\n');
    case 'assumed':
      return [
        `No answer came within ${waitLabel(waitMs)}. Proceed with your default: "${outcome.answer}".`,
        `In your final report, list it as an assumption on its own line: "- [가정] ${outcome.question.question} → ${outcome.answer}"`,
      ].join('\n');
    case 'cancelled':
      return 'The question was withdrawn because this stage is stopping. Do not wait for an answer.';
    case 'refused':
      if (outcome.reason === 'limit') {
        return `You already asked ${ASK_MAX_PER_STAGE} questions in this stage — no more. Decide yourself, proceed, and list the decision in your final report as "- [가정] <question> → <your choice>".`;
      }
      if (outcome.reason === 'invalid') {
        return 'The question or the defaultAnswer was empty, so nothing was asked. Decide yourself and list the decision in your final report as "- [가정] <question> → <your choice>".';
      }
      return 'Asking is not available right now. Decide yourself and list the decision in your final report as "- [가정] <question> → <your choice>".';
  }
}

/** The tool itself — exported so tests can call its handler without a Claude session. */
export function askOwnerTool(session: AskSession, waitMs: number) {
  return tool(
    ASK_TOOL_NAME,
    [
      'Ask the owner ONE question when you hit a genuinely ambiguous decision that would substantially change the result',
      'and that the task, the plan and the code do not settle. The owner is Korean and not a developer: write the question,',
      'options and default in plain Korean, no jargon.',
      `It waits up to ${waitLabel(waitMs)} for an answer. If none comes, proceed with your defaultAnswer and list it in your`,
      `final report as an assumption ("- [가정] ..."). At most ${ASK_MAX_PER_STAGE} questions per stage.`,
      'Do NOT use it for confirmation, permission, status updates, or anything you can reasonably decide yourself —',
      'decide those and note the decision in your report instead.',
    ].join(' '),
    {
      question: z.string().describe('The question, in plain Korean, one or two sentences.'),
      options: z.array(z.string()).optional().describe('2-4 short choices in plain Korean. Optional.'),
      defaultAnswer: z
        .string()
        .describe('What you will do if nobody answers in time — a sensible, safe choice, in plain Korean.'),
      why: z.string().optional().describe('One sentence in plain Korean: why this choice changes the result.'),
    },
    async (args, extra) => {
      const signal = (extra as { signal?: AbortSignal } | undefined)?.signal;
      let outcome: AskOutcome;
      try {
        outcome = await session.ask(args, signal);
      } catch (err) {
        console.warn(`[ask] 질문을 올리지 못했어요 (${err instanceof Error ? err.message : String(err)})`);
        outcome = { kind: 'refused', reason: 'error' };
      }
      return { content: [{ type: 'text' as const, text: askResultText(outcome, waitMs) }] };
    },
    { annotations: { title: '사장님께 묻기', readOnlyHint: true }, alwaysLoad: true },
  );
}

/** The in-process MCP server a stage's session gets (Options.mcpServers). */
export function askOwnerServer(session: AskSession, waitMs: number) {
  return createSdkMcpServer({
    name: ASK_SERVER_NAME,
    version: '1.0.0',
    alwaysLoad: true,
    // The tool waits on purpose; the call must not be cut off before its own deadline does.
    timeout: waitMs + 120_000,
    tools: [askOwnerTool(session, waitMs)],
  });
}
