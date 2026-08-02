import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { incrementWindowTokens, rolloverWindowIfElapsed } from '../db/quota.js';
import { getRun } from '../db/runs.js';
import { listBlockedTaskIds, listRecentWorkspaces, listTasks } from '../db/tasks.js';
import { listBacklog } from '../db/backlog.js';
import { getLessons } from '../owner/lessons.js';
import { runAgentStage } from '../engine/claude-agent.js';
import { enforceModelPolicy } from '../router/index.js';

/**
 * The owner's assistant: something to actually talk to.
 *
 * The dashboard could already show everything, and the briefing could already
 * summarise it — but neither could answer "왜 3번이 실패했어?" or be told
 * "그럼 알림 기능도 넣어줘". That gap is the difference between a tool you
 * operate and an assistant you work with.
 *
 * Two rules shape the design:
 *
 * 1. **It answers from real state, never from memory of a conversation.**
 *    Every reply is grounded in a snapshot of the queue, the runs and the
 *    lessons, rebuilt per question. An assistant that confidently invents the
 *    reason a task failed is worse than no assistant.
 * 2. **It proposes actions; the owner commits them.** It can say "다시
 *    시도할까요?" and hand back a button, but it never queues or retries
 *    anything itself. Queueing a task means running code on this machine
 *    unattended — that stays a deliberate click, exactly like every other
 *    write path in this app.
 */

export type AssistantActionKind = 'queue' | 'retry';

export interface AssistantAction {
  kind: AssistantActionKind;
  /** 'queue': the folder to work in. */
  workspacePath?: string;
  /** 'queue': what to ask the team for. */
  prompt?: string;
  /** 'retry': which task to put back. */
  taskId?: string;
  /** Button copy, already phrased for the owner. */
  label: string;
}

export interface AssistantReply {
  text: string;
  actions: AssistantAction[];
  /** Set when nothing was asked of the model — see the sleeping guard. */
  offline?: boolean;
}

export interface AskTurn {
  role: 'you' | 'assistant';
  text: string;
}

/** Keeps the prompt small: the last few exchanges are plenty of thread. */
const MAX_HISTORY_TURNS = 6;
const MAX_TASKS_IN_CONTEXT = 15;
const MAX_LESSONS_IN_CONTEXT = 6;

function shortTitle(raw: string): string {
  const line = raw.split('\n')[0].trim();
  return line.length > 70 ? `${line.slice(0, 69)}…` : line;
}

/**
 * A compact snapshot of everything the assistant is allowed to know.
 *
 * Deliberately terse — this is prepended to every question, so each extra
 * line is spent on every turn. Task ids are included because the retry action
 * needs one, and the model can only give back an id it was shown.
 */
export function buildAssistantContext(): string {
  const tasks = listTasks();
  const blocked = listBlockedTaskIds();
  const quota = rolloverWindowIfElapsed();
  const lessons = getLessons();
  const backlog = listBacklog();

  const lines: string[] = [];

  lines.push('## 지금 큐 상태');
  if (tasks.length === 0) {
    lines.push('- (비어 있음)');
  } else {
    for (const t of tasks.slice(-MAX_TASKS_IN_CONTEXT)) {
      const folder = t.workspacePath.split('/').filter(Boolean).pop() ?? t.workspacePath;
      const why = t.runId ? getRun(t.runId)?.lastPauseReason : null;
      lines.push(
        `- [${t.status}${blocked.has(t.id) ? '/앞작업때문에대기' : ''}] "${shortTitle(t.title || t.prompt)}"` +
          ` · 폴더 ${folder} · id=${t.id}` +
          (why ? `\n    이유: ${why.slice(0, 200)}` : ''),
      );
    }
  }

  lines.push('', '## 사용량');
  lines.push(
    `- 이번 창에서 쓴 양 ${quota.windowTokensUsed.toLocaleString()}` +
      (quota.sleeping ? ` · 한도 소진으로 ${quota.sleepUntil}까지 쉬는 중` : ' · 정상'),
  );

  const folders = listRecentWorkspaces(8);
  if (folders.length > 0) {
    lines.push('', '## 쓸 수 있는 작업 폴더 (새 작업을 제안할 때 이 중에서 고른다)');
    for (const f of folders) lines.push(`- ${f}`);
  }

  if (lessons.length > 0) {
    lines.push('', '## 팀이 반복해서 배운 것 (상위 몇 개)');
    for (const l of [...lessons].sort((a, b) => b.hits - a.hits).slice(0, MAX_LESSONS_IN_CONTEXT)) {
      lines.push(`- (${l.hits}번) ${l.text.slice(0, 160)}`);
    }
  }

  if (backlog.length > 0) {
    lines.push('', '## 팀이 제안해둔 개선 항목');
    for (const b of backlog.slice(0, 5)) lines.push(`- ${b.title}`);
  }

  return lines.join('\n');
}

const SYSTEM_PROMPT = [
  '너는 이 사람의 개발 전담 비서다. 이 사람은 혼자 개인 프로젝트를 만들고,',
  '너와 AI 개발팀이 밤새 대신 작업해 준다.',
  '',
  '## 답하는 방식',
  '- 한국어로, 짧게. 3~5문장이면 충분하다. 목록이 필요하면 목록으로.',
  '- **아래 제공된 상태에 있는 사실만** 말해라. 모르면 "그건 기록에 없어요"라고 해라.',
  '  실패 이유를 지어내는 비서는 없느니만 못하다.',
  '- 작업 id 같은 내부 값은 사람에게 보여주지 마라. 제목과 폴더로 말해라.',
  '- 도구(Read/Grep 등)를 쓰지 마라. 필요한 건 전부 아래에 있다.',
  '',
  '## 시켜야 할 일이 있으면 제안해라',
  '사용자가 무언가를 만들거나 고쳐달라고 하면, 네가 직접 하지 말고 아래 형식의',
  '줄을 답 맨 끝에 붙여라. 사용자가 버튼을 눌러야 실제로 실행된다.',
  '',
  '    - [실행] 새 작업 :: <폴더 절대경로> :: <팀에게 시킬 내용>',
  '    - [실행] 다시 시도 :: <작업 id>',
  '',
  '- 폴더는 위 "쓸 수 있는 작업 폴더" 중에서 고른다. 어느 폴더인지 모호하면',
  '  제안하지 말고 어느 폴더인지 먼저 물어라.',
  '- 시킬 내용은 팀이 그대로 읽고 작업할 수 있게 구체적으로 쓴다.',
  '- 사용자가 시키지 않았는데 멋대로 제안하지 마라. 질문에는 답만 한다.',
].join('\n');

/**
 * Pulls action proposals out of the reply and returns the prose without them.
 * Anything that doesn't parse cleanly is dropped rather than guessed at — a
 * half-read action becomes a button that does the wrong thing.
 */
export function parseActions(text: string): { text: string; actions: AssistantAction[] } {
  const actions: AssistantAction[] = [];
  const kept: string[] = [];

  for (const line of text.split('\n')) {
    const queue = /^\s*[-*]\s*\[실행\]\s*새 작업\s*::\s*(.+?)\s*::\s*(.+)$/.exec(line);
    if (queue) {
      const workspacePath = queue[1].trim();
      const prompt = queue[2].trim();
      if (workspacePath.startsWith('/') && prompt) {
        const folder = workspacePath.split('/').filter(Boolean).pop() ?? workspacePath;
        actions.push({
          kind: 'queue',
          workspacePath,
          prompt,
          label: `${folder}에 맡기기`,
        });
      }
      continue;
    }

    const retry = /^\s*[-*]\s*\[실행\]\s*다시 시도\s*::\s*(.+)$/.exec(line);
    if (retry) {
      const taskId = retry[1].trim();
      if (taskId) actions.push({ kind: 'retry', taskId, label: '다시 시도하기' });
      continue;
    }

    kept.push(line);
  }

  return { text: kept.join('\n').trim(), actions: actions.slice(0, 4) };
}

/**
 * Answers one question.
 *
 * Costs a (small) model call, so it is booked against the rate-limit window
 * like every other spend — an assistant that quietly ate the quota the queue
 * needed would be a bad trade.
 */
export async function askAssistant(message: string, history: AskTurn[]): Promise<AssistantReply> {
  // Asking while the window is exhausted would just fail slowly. Say so
  // instead — and say it from stored state, which still works.
  const quota = rolloverWindowIfElapsed();
  if (quota.sleeping) {
    return {
      text:
        '지금은 이번 사용량을 다 써서 답을 만들 수 없어요. ' +
        (quota.sleepUntil
          ? `${new Date(quota.sleepUntil).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}쯤 다시 물어봐 주세요.`
          : '조금 뒤에 다시 물어봐 주세요.') +
        ' 그 사이에도 화면 위쪽 요약은 그대로 볼 수 있어요.',
      actions: [],
      offline: true,
    };
  }

  const thread = history
    .slice(-MAX_HISTORY_TURNS)
    .map((t) => `${t.role === 'you' ? '사용자' : '너'}: ${t.text}`)
    .join('\n');

  const promptText = [
    buildAssistantContext(),
    '',
    thread ? `## 앞선 대화\n${thread}\n` : '',
    '## 사용자의 말',
    message,
  ]
    .filter(Boolean)
    .join('\n');

  const cwd = join(dirname(config.dbPath), 'assistant');
  mkdirSync(cwd, { recursive: true });

  const { modelId } = enforceModelPolicy('sonnet', config.models);

  const result = await runAgentStage({
    stage: 'assistant',
    systemPrompt: SYSTEM_PROMPT,
    promptText,
    modelId,
    cwd,
    // One answer, not an investigation — everything it needs is in the prompt.
    maxTurns: 2,
    permissionMode: 'plan',
    runId: `assistant:${Date.now()}`,
  });

  const spent =
    result.usage.inputTokens +
    result.usage.outputTokens +
    result.usage.cacheReadTokens +
    result.usage.cacheWriteTokens;
  if (spent > 0) incrementWindowTokens(spent);

  if (result.rateLimit && result.rateLimit.status !== 'allowed') {
    return { text: '방금 사용량 한도에 걸렸어요. 조금 뒤에 다시 물어봐 주세요.', actions: [], offline: true };
  }
  if (result.isError || !result.text.trim()) {
    return {
      text: `답을 만들지 못했어요${result.errorDetail ? ` (${result.errorDetail})` : ''}. 다시 물어봐 주세요.`,
      actions: [],
      offline: true,
    };
  }

  return { ...parseActions(result.text), offline: false };
}
