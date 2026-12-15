import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_TASK_ENGINE, detectImageType, type SteerNote } from '@aiteam/shared';
import { recordActivity } from './activity.js';
import { askOwnerEnabled, createAskSession, type AskOutcome } from './ask-owner.js';
import { isCancelled, registerSession, unregisterSession } from './cancellation.js';
import { activityContextOf, type RunAgentStageParams, type RunAgentStageResult, type StageUsage } from './claude-agent.js';
import { liveSteerDeliverer, openLiveSteer, StageInput } from './stage-input.js';

/**
 * Deterministic fake used only when AITEAM_TEST_FAKE_ENGINE=1 (runAgentStage
 * loads this file only then). Simulates a one-time rate limit on the stage
 * named in AITEAM_TEST_RL_STAGE (a marker file in cwd makes it fire exactly
 * once, so the resume attempt succeeds), and writes a real file to cwd on
 * success so git checkpoints and the resume-skip path exercise real code.
 * Spends zero tokens.
 *
 * Verdict lines (M62): the fake tech lead approves and the fake QA passes, in
 * the first-line format the personas ask for. To fake the other endings:
 * - AITEAM_TEST_REJECT_STAGE=<stage>      that stage answers 조건부 승인
 * - AITEAM_TEST_NO_VERDICT_STAGE=<stage>  that stage writes no verdict line
 * - AITEAM_TEST_QA_FAIL=1                 QA answers `QA 판정: 실패`
 * - AITEAM_TEST_BLOCKED_STAGE=<stage>     that stage adds a `막힘: …` line
 * - AITEAM_TEST_STAGE_REPORT={"stage":"text"}  that stage reports exactly this
 * - AITEAM_TEST_STAGE_FILES={"stage":{"path":"text"|null}}  that stage also writes (null: deletes) these
 * - AITEAM_TEST_TURN_LIMIT_STAGE=<stage>  that stage runs out of turns
 * - AITEAM_TEST_WARN_STAGE=<stage>        that stage succeeds with a limit warning
 */
export async function runFakeAgentStage(params: RunAgentStageParams): Promise<RunAgentStageResult> {
  const liveLines = await fakeLiveWindow(params);
  const resumed = fakeResumes(params);
  const result = { ...fakeRunAgentStage(params), sessionId: resumed ? params.resume!.sessionId : randomUUID(), resumed };
  return withLiveLines(result, [...fakeImageLines(params), ...liveLines]);
}

async function fakeDelay(): Promise<void> {
  // UI/demo hook: real stages take minutes, fake ones finish instantly, which
  // makes it impossible to look at (or capture) the dashboard mid-run.
  const ms = Number(process.env.AITEAM_TEST_STAGE_DELAY_MS ?? '0');
  if (ms > 0) await new Promise((r) => setTimeout(r, ms));
}

/** What a fake stage appears to have done, for the M55 live activity view. 2–3 entries per stage. */
function fakeActivity(params: RunAgentStageParams): void {
  const ctx = activityContextOf(params);
  recordActivity(ctx, { kind: 'read', target: 'README.md' });
  recordActivity(ctx, { kind: 'write', target: `${params.stage}.txt` });
  if (params.stage === 'qa' || params.stage === 'backend' || params.stage === 'frontend') {
    recordActivity(ctx, { kind: 'run', target: 'pnpm test' });
  }
}

/** A Claude stage that belongs to a run: it can take notes mid-stage and ask the owner (M59). */
function isLiveStage(params: RunAgentStageParams): boolean {
  return (params.engine ?? DEFAULT_TASK_ENGINE) === 'claude' && params.role !== undefined;
}

/** "[ask] 답: B안" — what a fake stage reports about the question it asked. */
function fakeAskLine(outcome: AskOutcome): string {
  switch (outcome.kind) {
    case 'answered':
      return `[ask] 답: ${outcome.answer}`;
    case 'assumed':
      return `- [가정] ${outcome.question.question} → ${outcome.answer}`;
    case 'cancelled':
      return '[ask] 질문을 거뒀어요';
    case 'refused':
      return `[ask] 묻지 못했어요 (${outcome.reason})`;
  }
}

/**
 * M59 in the fake engine: the window in which a fake Claude stage "works" is
 * the same window a real one would take notes and ask in, so the routes, the
 * events and the pipeline can be checked end to end without tokens.
 *
 * - Notes sent while the stage runs go in live (consumed by this stage, live),
 *   and show up in its report as `[live] ...` lines (and in the prompt log).
 * - AITEAM_TEST_ASK_STAGE=<stage> makes that stage ask one question through
 *   the real ask_owner flow (DB, events, phone, wait, default) before working.
 *
 * Returns the extra report lines. Non-live stages just wait out the delay.
 */
async function fakeLiveWindow(params: RunAgentStageParams): Promise<string[]> {
  if (!isLiveStage(params)) {
    await fakeDelay();
    return [];
  }
  const { runId, stage } = params;
  const lines: string[] = [];
  const input = new StageInput();
  const deliver = liveSteerDeliverer({
    runId,
    stage,
    input,
    emit: params.onEvent,
    onNotes: (notes: SteerNote[]) => {
      for (const note of notes) lines.push(`[live] ${note.text}`);
      if (process.env.AITEAM_TEST_PROMPT_LOG) {
        appendFileSync(
          process.env.AITEAM_TEST_PROMPT_LOG,
          `=== ${stage} (live)\n${notes.map((n) => n.text).join('\n')}\n`,
        );
      }
    },
  });
  const closeLive = openLiveSteer(runId, deliver);
  const ask = askOwnerEnabled() ? createAskSession({ runId, stage, role: params.role!, emit: params.onEvent }) : null;
  try {
    deliver();
    if (ask && process.env.AITEAM_TEST_ASK_STAGE === stage && !isCancelled(runId)) {
      // A cancel while it waits withdraws the question, as it would on a real session.
      registerSession(runId, async () => {
        input.close();
        ask.dispose();
      });
      try {
        const outcome = await ask.ask({
          question: '[fake] 목록은 최신순과 이름순 중 어느 쪽으로 정렬할까요?',
          options: ['최신순', '이름순'],
          defaultAnswer: '최신순',
          why: '첫 화면에 무엇이 먼저 보일지가 달라져요',
        });
        lines.push(fakeAskLine(outcome));
      } finally {
        unregisterSession(runId);
      }
    }
    await fakeDelay();
  } finally {
    closeLive();
    input.close();
    ask?.dispose();
  }
  return lines;
}

/**
 * The fake engine's trace of attached pictures (M59): it reads each file the
 * way a real stage would and says what it found, in the report (`[images] …`)
 * and the prompt log — so a test can tell which stages were shown pictures.
 */
function fakeImageLines(params: RunAgentStageParams): string[] {
  if (!params.images?.length || isCancelled(params.runId)) return [];
  const seen = params.images.map((img) => {
    try {
      const bytes = readFileSync(img.path);
      return `${detectImageType(bytes) ?? 'unknown'}:${bytes.length}`;
    } catch {
      return 'missing';
    }
  });
  const line = `[images] ${params.images.length}장 받음 (${seen.join(', ')})`;
  if (process.env.AITEAM_TEST_PROMPT_LOG) {
    appendFileSync(process.env.AITEAM_TEST_PROMPT_LOG, `=== ${params.stage} (images)\n${line}\n`);
  }
  return [line];
}

/** The fake result with what happened during its live window appended. */
function withLiveLines(result: RunAgentStageResult, lines: string[]): RunAgentStageResult {
  if (lines.length === 0 || result.cancelled || result.isError) return result;
  const extra = lines.join('\n');
  return { ...result, text: `${result.text}\n\n${extra}`, report: `${result.report}\n\n${extra}` };
}

/** The fake engine treats every session it reported as still there — Claude only, like the real one (M60). */
function fakeResumes(params: RunAgentStageParams): boolean {
  return (params.engine ?? DEFAULT_TASK_ENGINE) === 'claude' && params.resume !== undefined;
}

/** Calls that wrote a pass file so far (AITEAM_TEST_PASS_FILES) — numbers them apart. */
let fakePassCount = 0;

function fakeRunAgentStage(params: RunAgentStageParams): RunAgentStageResult {
  const zeroUsage: StageUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };

  // Real cancellation-registry check (not a test-only stub) — this is what
  // lets test/cancel.test.ts exercise the whole scheduler+pipeline path
  // without spending tokens: call cancelRun(runId) mid-test and the very next
  // fake stage reports cancelled, exactly like the real engine would.
  if (isCancelled(params.runId)) {
    return {
      text: '',
      report: '',
      usage: zeroUsage,
      totalCostUsd: 0,
      rateLimit: null,
      authError: false,
      isError: true,
      cancelled: true,
      transientError: false,
      maxTurnsReached: false,
      errorDetail: 'cancelled by owner',
    };
  }

  // Test-only: what each fake stage was asked, so a check can read the prompt (M56 ⑨).
  // A resumed session (M60) is asked only its continuation message.
  if (process.env.AITEAM_TEST_PROMPT_LOG) {
    const line = fakeResumes(params)
      ? `=== ${params.stage} (resumed ${params.resume!.sessionId})\n${params.resume!.promptText}\n`
      : `=== ${params.stage}\n${params.promptText}\n`;
    appendFileSync(process.env.AITEAM_TEST_PROMPT_LOG, line);
  }

  const rlStage = process.env.AITEAM_TEST_RL_STAGE;
  const marker = join(params.cwd, `.faketest-rl-${params.stage}`);

  if (rlStage && params.stage === rlStage && !existsSync(marker)) {
    writeFileSync(marker, 'seen'); // so the resume attempt of this stage succeeds
    const secs = Number(process.env.AITEAM_TEST_RL_RESET_SECS ?? '3');
    return {
      text: '',
      report: '',
      usage: zeroUsage,
      totalCostUsd: 0,
      rateLimit: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + secs },
      authError: false,
      isError: false,
      cancelled: false,
      transientError: false,
      maxTurnsReached: false,
      errorDetail: null,
    };
  }

  // M50: AITEAM_TEST_TIMEOUT_STAGE makes the named stage report a timeout, so
  // the pipeline's handling can be checked without waiting ninety minutes.
  if (process.env.AITEAM_TEST_TIMEOUT_STAGE === params.stage) {
    return {
      text: '',
      report: '',
      usage: zeroUsage,
      totalCostUsd: 0,
      rateLimit: { status: 'allowed', resetsAt: null },
      authError: false,
      isError: true,
      cancelled: false,
      transientError: false,
      maxTurnsReached: false,
      timedOut: true,
      errorDetail: '90분 넘게 끝나지 않아 멈췄어요 — 같은 곳을 맴돌았거나 응답이 끊겼을 수 있어요',
    };
  }

  // Same one-shot trick for a dropped connection, so the pause-and-retry path
  // can be exercised without actually pulling the network out.
  const netStage = process.env.AITEAM_TEST_NET_STAGE;
  const netMarker = join(params.cwd, `.faketest-net-${params.stage}`);
  if (netStage && params.stage === netStage && !existsSync(netMarker)) {
    writeFileSync(netMarker, 'seen');
    return {
      text: '',
      report: '',
      usage: zeroUsage,
      totalCostUsd: 0,
      rateLimit: { status: 'allowed', resetsAt: null },
      authError: false,
      isError: true,
      cancelled: false,
      transientError: true,
      maxTurnsReached: false,
      errorDetail: 'fetch failed: ECONNRESET',
    };
  }

  // M55 ③: a stage that gets this far actually "works" — leave a few plausible
  // tool calls behind so the dashboard's activity view has something to show.
  fakeActivity(params);

  // Test hook: a canned assistant reply. The assistant's value is the whole
  // chain — parse the proposals out, check each against real rows, rewrite the
  // labels — and none of that is exercised by a fake that answers "[fake
  // assistant]". This lets a test hand it a reply containing real ids and
  // assert on what comes out the far end.
  const cannedAssistant = process.env.AITEAM_TEST_ASSISTANT_TEXT;
  if (cannedAssistant && params.stage === 'assistant') {
    return {
      text: cannedAssistant,
      report: cannedAssistant,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      totalCostUsd: 0,
      rateLimit: okSignal(params.stage),
      authError: false,
      isError: false,
      cancelled: false,
      transientError: false,
      maxTurnsReached: false,
      errorDetail: null,
    };
  }

  // Test hook: fake CEO verdict that files backlog items.
  if (process.env.AITEAM_TEST_CEO_ITEMS === '1' && params.stage === 'ceo') {
    writeFileSync(join(params.cwd, 'ceo.txt'), 'verdict\n');
    const verdict = [
      '부분적으로 어긋남 — 동작은 하지만 오너 원칙 4(마감)에 미치지 못함.',
      '',
      '- [개선] 한글 파일명 빈 문자열 처리 :: remember.md:44에서 한글 토픽이 전부 제거되면 파일명이 비어 실패한다. 폴백 규칙 추가 필요.',
      '- [개선] 에러 메시지 사용자 친화적으로 :: 실패 시 스택만 노출된다. 무엇을 해야 하는지 한 줄로 안내할 것.',
    ].join('\n');
    return {
      text: verdict,
      report: verdict,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      totalCostUsd: 0,
      rateLimit: { status: 'allowed', resetsAt: null },
      authError: false,
      isError: false,
      cancelled: false,
      transientError: false,
      maxTurnsReached: false,
      errorDetail: null,
    };
  }

  // Test hook: make the fake tech lead reject once, so the rework loop can be
  // exercised without spending tokens.
  const rejectStage = process.env.AITEAM_TEST_REJECT_STAGE;
  if (rejectStage && params.stage === rejectStage) {
  writeFileSync(join(params.cwd, `${params.stage}.txt`), `[fake ${params.stage}]\n`);
    const rejection = '판정: 조건부 승인\n핵심 근거: 한글 파일명 처리에 버그가 있어 수정 후 병합 필요합니다.';
    return {
      text: rejection,
      report: rejection,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      totalCostUsd: 0,
      rateLimit: { status: 'allowed', resetsAt: null },
      authError: false,
      isError: false,
      cancelled: false,
      transientError: false,
      maxTurnsReached: false,
      errorDetail: null,
    };
  }

  // AITEAM_TEST_BIG_DIFF makes fake stages write a diff large enough to clear
  // the small-diff auto-approve threshold, so verification stages actually run.
  const body =
    process.env.AITEAM_TEST_BIG_DIFF === '1'
      ? Array.from({ length: 40 }, (_, i) => `line ${i} of fake ${params.stage}`).join('\n')
      : `[fake ${params.stage}] ${params.promptText.slice(0, 40)}`;
  // M48: AITEAM_TEST_NOOP_STAGE makes the named stage change nothing — the
  // "already done" case, where an engineer finds the work in place.
  if (process.env.AITEAM_TEST_NOOP_STAGE !== params.stage) {
    writeFileSync(join(params.cwd, `${params.stage}.txt`), `${body}\n`);
    // M61: AITEAM_TEST_PASS_FILES=1 has every call also leave a file of its
    // own, so the same engineer's second pass (a rework) has a diff of its own
    // instead of rewriting identical bytes.
    if (process.env.AITEAM_TEST_PASS_FILES === '1') {
      fakePassCount += 1;
      writeFileSync(join(params.cwd, `${params.stage}-pass${fakePassCount}.txt`), `${body}\n`);
    }
  }

  // M12: AITEAM_TEST_HUGE_USAGE_STAGE reports a large token count on the
  // named stage only, so the runaway-budget check in pipeline.ts can be
  // exercised without an hour of real agent turns. Every other stage keeps
  // the normal 2-token fake usage.
  const hugeUsageStage = process.env.AITEAM_TEST_HUGE_USAGE_STAGE;
  // M38: AITEAM_TEST_EVERY_STAGE_USAGE gives EVERY stage the same moderate
  // spend, so a multi-stage run can pile up past the runaway threshold without
  // any single stage going near it. That is the shape the guard used to get
  // wrong — it compared the running total, so a long, well-behaved pipeline
  // tripped it and blamed whichever stage happened to be last.
  const everyStage = Number(process.env.AITEAM_TEST_EVERY_STAGE_USAGE ?? '0');
  const usage =
    hugeUsageStage && params.stage === hugeUsageStage
      ? { inputTokens: 1, outputTokens: 50_000, cacheReadTokens: 0, cacheWriteTokens: 0 }
      : everyStage > 0
        ? { inputTokens: 1, outputTokens: everyStage, cacheReadTokens: 0, cacheWriteTokens: 0 }
        : { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };

  // M16: AITEAM_TEST_TREND_TEXT=1 makes a fake stage answer in the study
  // format, so the idle-study loop (scheduler → studyRole → parse → save) can
  // be exercised end to end without spending a real session on it.
  if (process.env.AITEAM_TEST_TREND_TEXT === '1') {
    const notes = [
      `- [흐름] ${params.stage} 분야의 검증된 방식 :: 도입 :: 지금 그대로 쓸 만하다`,
      `- [흐름] 대규모 조직을 전제한 방식 :: 지양 :: 1인 규모라 관리 비용만 늘어난다`,
    ].join('\n');
    return {
      text: notes,
      report: notes,
      usage,
      totalCostUsd: 0,
      rateLimit: { status: 'allowed', resetsAt: null },
      authError: false,
      isError: false,
      cancelled: false,
      transientError: false,
      maxTurnsReached: false,
      errorDetail: null,
    };
  }

  for (const [path, content] of Object.entries(stageEnv<Record<string, string | null>>('AITEAM_TEST_STAGE_FILES', params.stage) ?? {})) {
    if (content === null) rmSync(join(params.cwd, path), { force: true });
    else writeFileSync(join(params.cwd, path), content);
  }

  const report = stageEnv<string>('AITEAM_TEST_STAGE_REPORT', params.stage) ?? fakeReportText(params.stage);
  const turnLimit = process.env.AITEAM_TEST_TURN_LIMIT_STAGE === params.stage;
  return {
    text: report,
    report,
    usage,
    totalCostUsd: 0,
    rateLimit: okSignal(params.stage),
    authError: false,
    isError: turnLimit,
    cancelled: false,
    transientError: false,
    maxTurnsReached: turnLimit,
    errorDetail: null,
  };
}

/** What a stage that got through reports: allowed, or a warning (the request passed all the same). */
function okSignal(stage: string): RunAgentStageResult['rateLimit'] {
  return { status: process.env.AITEAM_TEST_WARN_STAGE === stage ? 'allowed_warning' : 'allowed', resetsAt: null };
}

/** This stage's entry in a JSON-object test variable. */
function stageEnv<T>(name: string, stage: string): T | undefined {
  return (JSON.parse(process.env[name] || '{}') as Record<string, T>)[stage];
}

/** A successful stage's closing report: the verdict line first, where the personas put it (M62). */
function fakeReportText(stage: string): string {
  const lines = [demoReportText(stage) ?? `[fake ${stage}] done`];
  if (process.env.AITEAM_TEST_NO_VERDICT_STAGE !== stage) {
    if (stage === 'techlead') lines.unshift('판정: 승인');
    if (stage === 'qa') lines.unshift(`QA 판정: ${process.env.AITEAM_TEST_QA_FAIL === '1' ? '실패' : '통과'}`);
  }
  if (process.env.AITEAM_TEST_BLOCKED_STAGE === stage) lines.push('막힘: [fake] 요청한 내용대로는 만들 수 없어요');
  return lines.join('\n');
}

/**
 * Natural-sounding stage reports for the README demo capture
 * (AITEAM_DEMO_TEXT=1, only reachable inside the fake engine).
 *
 * The dashboard renders a stage's report text in the office speech bubbles, so
 * a screen recording made with the fake engine otherwise shows
 * "[fake backend] done" floating over the room. Tests keep the default marker
 * text — they assert on it — so this stays opt-in and never changes what any
 * test sees.
 */
function demoReportText(stage: string): string | null {
  if (process.env.AITEAM_DEMO_TEXT !== '1') return null;
  const byStage: Record<string, string> = {
    pm: '무엇을 만들지 정리했어요',
    designer: '화면 구성을 잡았어요',
    backend: '서버 쪽을 만들었어요',
    frontend: '화면을 만들었어요',
    qa: '테스트를 돌려 확인했어요',
    techlead: '검토 끝났어요',
    devops: '빌드 설정을 손봤어요',
    ceo: '방향이 맞는지 봤어요',
  };
  return byStage[stage] ?? '맡은 일을 끝냈어요';
}
