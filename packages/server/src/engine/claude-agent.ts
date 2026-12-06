import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  getSessionInfo,
  query,
  type McpServerConfig,
  type Options,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { isCancelled, registerSession, unregisterSession } from './cancellation.js';
import { DEFAULT_TASK_ENGINE, detectImageType, type SteerNote, type TaskEngine, type WsEvent } from '@aiteam/shared';
import type { StageImage } from '../attachments/index.js';
import { looksLikeSecretPath } from '../security/secret-paths.js';
import { recordActivity, recordToolUse, type ActivityContext } from './activity.js';
import {
  ASK_MAX_PER_STAGE,
  ASK_SERVER_NAME,
  ASK_TOOL_ID,
  askOwnerEnabled,
  askOwnerServer,
  askWaitMs,
  createAskSession,
  waitLabel,
  type AskOutcome,
  type AskSession,
} from './ask-owner.js';
import { claudeCodeStatus } from './login-status.js';
import { noteRateLimitInfo } from '../scheduler/usage-gate.js';
import { deliverSteerNow, liveSteerDeliverer, openLiveSteer, StageInput, stageImageBlocks } from './stage-input.js';
import { startStageTimer } from './stage-timer.js';

export type PermissionMode = Options['permissionMode'];

export interface RunAgentStageParams {
  /** Stage/agent name (e.g. "planner", "coder") — used as the session title and in error context. */
  stage: string;
  systemPrompt: string;
  promptText: string;
  modelId: string;
  /** Workspace directory the agent is scoped to (acceptEdits/tool access never leaves this). */
  cwd: string;
  maxTurns: number;
  /**
   * The run this stage belongs to. Used to register the live session in the
   * cancellation registry (see engine/cancellation.ts) so an external
   * POST /api/tasks/:id/cancel can interrupt it, and to check whether a
   * cancel was already requested before this stage even started.
   */
  runId: string;
  /**
   * Not in the coordinator's literal function-signature shorthand, but
   * required by M6 item 7 (per-stage permissionMode from the preset) — added
   * as an extra optional param, defaulting to 'acceptEdits'. Flagged in the
   * M6 report as a resolved inconsistency between the two instructions.
   */
  permissionMode?: PermissionMode;
  /** Which coding agent runs the stage (M51). Claude unless the task chose Codex. */
  engine?: TaskEngine;
  /**
   * The teammate acting (pm, backend, qa, ...). When set, what the stage reads,
   * edits and runs is logged for the dashboard's live activity view (M55 ③).
   * Side calls that are not part of a run (assistant, study, scout) leave it
   * unset and are not logged.
   */
  role?: string;
  /** The workload tier the router picked — Codex maps it to reasoning effort. */
  tier?: 'opus' | 'sonnet';
  /**
   * Stall limit for this one call, overriding stageTimeoutMs(). For short
   * side calls (idea scouting) whose hang should not hold for the 90 minutes
   * a real implementation stage is allowed.
   */
  timeoutMs?: number;
  /**
   * The run's event sink (M59). A Claude stage that is part of a run (`role`
   * set) announces a note it took mid-stage (`steer-consumed`) and the
   * questions it asks the owner (`question-asked` / `question-resolved`).
   */
  onEvent?: (event: WsEvent) => void;
  /**
   * Pictures the owner attached to the task (M59), for the stages that are
   * shown them (see attachments/index.ts stageSeesImages). Claude gets them as
   * image blocks in the first message; Codex as local_image inputs.
   */
  images?: readonly StageImage[];
  /**
   * M60: this stage was cut off before (rate limit, dropped connection) in the
   * Claude session `sessionId`. When that session is still on disk for this
   * same folder, it is continued — `promptText` here goes in as its next
   * message — instead of a new session re-reading everything from zero. When
   * it is gone, or the CLI refuses it, the stage starts fresh with the full
   * prompt above. Claude only; Codex ignores it.
   */
  resume?: { sessionId: string; promptText: string };
}

export interface StageUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface RateLimitSignal {
  status: 'allowed' | 'allowed_warning' | 'rejected';
  resetsAt: number | null;
}

export interface RunAgentStageResult {
  /**
   * Everything the stage said, start to finish — the running narration
   * ("먼저 파일을 읽겠습니다…") followed by its closing report. Blocks are
   * separated by a blank line. Harvesting `[교훈]`/`[개선]` lines reads this.
   */
  text: string;
  /**
   * Only what the stage handed over: its closing message (padded with the
   * blocks just before it when that alone is too thin to read). This is what
   * the next stage, the verdict check and the team chat should see — the
   * narration in front of it pushed the actual report past every summary cap.
   */
  report: string;
  usage: StageUsage;
  /** Notional USD cost as reported by the SDK's result message — informational only, not billed (Pro subscription login). */
  totalCostUsd: number;
  /**
   * Most recent rate_limit_info observed during the session, or null if the
   * SDK never emitted a rate_limit_event. This is a faithful report of what
   * was seen — the caller decides whether `status !== 'allowed'` means "must
   * pause" (see orchestrator/pipeline.ts).
   */
  rateLimit: RateLimitSignal | null;
  /**
   * True when a signal indicated the OAuth token itself is the problem
   * (assistant message error 'authentication_failed'/'oauth_org_not_allowed',
   * or a success-subtype result with api_error_status 401/403) — deliberately
   * kept distinct from rate limiting, since auth failures are not resolved by
   * waiting and sleeping would be wrong.
   */
  authError: boolean;
  /** True if the final result reported is_error, for any reason. */
  isError: boolean;
  /**
   * True when this stage stopped because the owner cancelled it (M12) —
   * distinct from every other stop reason, since it was asked for rather than
   * discovered. The caller finalizes the whole run+task as 'cancelled', not
   * 'failed' or 'paused'.
   */
  cancelled: boolean;
  /**
   * The session ended only because it used up `maxTurns`. Callers should treat
   * this as a soft stop and keep whatever work was produced — a real agentic
   * session often does most of the job before the cap bites.
   */
  maxTurnsReached: boolean;
  /**
   * A dropped connection / upstream blip rather than a real failure. Treated
   * as a resumable pause, because the overnight case (laptop sleeps, Wi-Fi
   * drops, upstream 503) would otherwise kill a task permanently.
   */
  transientError: boolean;
  /** Best-effort extra context when authError/isError is true; null when the stage succeeded cleanly. */
  errorDetail: string | null;
  /**
   * The stage ran past its wall-clock limit and was interrupted (M50) — see
   * stageTimeoutMs(). A hard stop, not a pause: retrying the same stuck
   * session on a timer would just burn the window again.
   */
  timedOut?: boolean;
  /**
   * The Claude session the stage ran in (M60), when the SDK reported one — what
   * an interrupted stage's next attempt continues. See RunAgentStageParams.resume.
   */
  sessionId?: string | null;
  /** True when this stage continued an earlier session rather than starting a new one (M60). */
  resumed?: boolean;
}

/**
 * Unattended permission policy.
 *
 * IMPORTANT — learned the hard way: listing tools in `allowedTools` makes the
 * SDK pre-approve them and skip `canUseTool` entirely (it logs
 * CLAUDE_SDK_CAN_USE_TOOL_SHADOWED). With that in place an agent happily ran
 * `echo hello > /Users/<me>/note.txt` and wrote **outside the workspace** —
 * `cwd` alone confines nothing. So the tool list below is enforced by our own
 * `canUseTool` guard instead of being handed to `allowedTools`, which is also
 * what keeps every path inside the workspace.
 */
const ALLOWED_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'];

/**
 * Unattended Bash policy: an allowlist, not a blocklist.
 *
 * The old blocklist regexes were trivially bypassed — `rm -rf $HOME` (variable
 * expansion), `python3 -c "shutil.rmtree(...)"` (interpreter one-liner), and
 * `$(...)`/backtick substitution all sailed through, because a blocklist can
 * only name the attacks someone already thought of. Nobody is watching an
 * unattended run, so the policy is inverted: one simple command per call,
 * head binary from a known set, no shell metacharacters at all. Agents that
 * need sequencing just make several Bash calls.
 *
 * Honest limit: running project code (npm test, node script.js) executes
 * whatever that code does — full containment needs an OS sandbox, not a
 * string filter. This guard stops direct destructive commands and
 * prompt-injection one-liners, which is the realistic overnight threat.
 */
const SHELL_METACHARS = /[;&|<>`$\\]|\r|\n/;

/**
 * Binaries an unattended agent may invoke as the head of a command.
 *
 * Deliberately does NOT include `curl`/`wget`/any HTTP client. `WebFetch` and
 * `WebSearch` are already on DISALLOWED_TOOLS below specifically to keep an
 * unattended session from reaching the open internet (the realistic threat
 * being a prompt-injected file telling the agent to exfiltrate something) —
 * adding curl here would reopen that exact hole through Bash instead of the
 * tool it was closed on. If a task genuinely needs to hit a URL, that's a
 * human call, not an unattended one.
 */
const COMMAND_ALLOWLIST = new Set([
  // read / inspect
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'find', 'file', 'stat',
  'tree', 'diff', 'pwd', 'which', 'echo', 'sort', 'uniq', 'date', 'true', 'test',
  // project tooling (test runners execute project code — see doc comment)
  'node', 'npm', 'pnpm', 'npx', 'yarn', 'tsc', 'vitest', 'jest',
  'python3', 'python', 'pytest', 'go', 'cargo',
  // M12: stacks beyond JS/Python/Go used to hit a wall immediately — a Ruby,
  // Java, or Docker-based project couldn't even run its own test suite.
  'ruby', 'gem', 'bundle', 'rspec',
  // Real Java/Kotlin projects invoke the checked-in wrapper (./gradlew,
  // ./mvnw), never the bare binary — both forms allowed, bare ones kept too
  // in case a global install is what's actually on PATH.
  'java', 'javac', 'mvn', 'gradle', 'gradlew', './gradlew', './mvnw',
  'docker', 'docker-compose', 'make',
  // file ops — every path-ish argument is workspace-checked below
  'mkdir', 'touch', 'cp', 'mv', 'rm', 'ln', 'sed', 'awk',
  'git',
]);

/** Interpreters whose inline-code flags would smuggle arbitrary programs past the allowlist. */
const INTERPRETERS = new Set(['node', 'npx', 'python3', 'python']);
const INLINE_EVAL_FLAGS = new Set(['-c', '-e', '-p', '--eval', '--print', '--input-type']);

/**
 * Validates one Bash command against the unattended policy.
 * Returns a deny reason, or null to allow. Exported for direct testing —
 * this is the highest-stakes pure function in the codebase.
 */
export function guardBashCommand(cwd: string, command: string): string | null {
  if (SHELL_METACHARS.test(command)) {
    return 'shell metacharacters (;|&<>`$\\) are not permitted — run one simple command per Bash call';
  }

  const tokens = command
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^['"]+|['"]+$/g, ''));
  const head = tokens[0] ?? '';
  if (!COMMAND_ALLOWLIST.has(head)) {
    return `"${head}" is not on the unattended command allowlist`;
  }

  if (INTERPRETERS.has(head) && tokens.some((t) => INLINE_EVAL_FLAGS.has(t))) {
    return 'inline code flags (-c/-e/--eval) are not permitted — write a script file inside the workspace and run that';
  }

  if (head === 'git') {
    if (tokens.includes('push')) return 'git push is not permitted in unattended runs';
    if (tokens.includes('--global') || tokens.includes('--system')) {
      return 'git config outside the repository is not permitted';
    }
  }

  // Docker containers are otherwise a legitimate, valuable addition (build,
  // compose, exec, logs — a real containerized project needs these), and the
  // path-boundary check below already blocks the dominant escape vector
  // (`-v /any/host/path:...` or `-v ~/...:...` resolving outside the
  // workspace, including the ".."-relative and colon-joined src:dst form —
  // verified: path.resolve walks the ".." before the trailing ":dst" garbage
  // is ever consulted). What it can't catch is privilege escalation that
  // needs no path argument at all — `--privileged` opens the whole host
  // regardless of any volume mount. Named explicitly, the same way `rm` gets
  // extra rules beyond the generic allowlist.
  if (head === 'docker' || head === 'docker-compose') {
    const DANGEROUS_DOCKER_FLAGS =
      /^--(privileged|cap-add|device|pid|network|ipc|userns|security-opt|user)(=.*)?$/;
    if (tokens.some((t) => DANGEROUS_DOCKER_FLAGS.test(t))) {
      return 'docker flags that escalate host privileges (--privileged/--cap-add/--pid=host/--network=host/etc.) are not permitted in unattended runs';
    }
  }

  // Any token that looks like a path (absolute, ~, or containing ..) must
  // resolve inside the workspace. Relative names like "install" resolve
  // inside cwd and pass untouched.
  for (const t of tokens.slice(1)) {
    if (t.startsWith('-') || t === '') continue;
    const looksPathy = t.startsWith('/') || t.startsWith('~') || t.includes('..');
    if (!looksPathy) continue;
    const expanded = t.startsWith('~') ? join(homedir(), t.slice(1).replace(/^\//, '')) : t;
    if (!isInsideWorkspace(cwd, expanded)) {
      return `path is outside the workspace: ${t}`;
    }
  }

  // Same credential guard as buildToolGuard's Read/Write/Edit check, applied
  // to every non-flag argument — `cat .env`, `cp .env /tmp/x`, `grep KEY
  // .env` all name the file as a plain relative token, which the loop above
  // never inspects (it only cares whether a PATHY token stays inside the
  // workspace, not what the file actually is).
  for (const t of tokens.slice(1)) {
    if (t.startsWith('-') || t === '') continue;
    if (looksLikeSecretPath(t)) {
      return `refusing to touch what looks like a credential file: ${t} — an agent never needs the actual value, only that the variable exists`;
    }
  }

  // rm gets two extra rules: never the workspace root itself, never .git —
  // the git history *is* the crash/resume checkpoint store.
  if (head === 'rm') {
    for (const t of tokens.slice(1)) {
      if (t.startsWith('-') || t === '') continue;
      if (/(^|\/)\.git(\/|$)/.test(t)) return 'refusing to delete .git — it is the checkpoint store';
      if (resolve(cwd, t) === resolve(cwd)) return 'refusing to delete the workspace root';
    }
  }

  return null;
}

/** True when `p` resolves to something at or beneath `root`. */
function isInsideWorkspace(root: string, p: string): boolean {
  const rel = relative(root, resolve(root, p));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Builds the permission callback for one stage. Denies anything outside the
 * allow-list, any path argument that escapes the workspace, and any shell
 * command that would write outside it — while never blocking on a prompt, so
 * an overnight run can't stall waiting for a human.
 */
function buildToolGuard(cwd: string, extraTools: readonly string[] = []) {
  return async (toolName: string, input: Record<string, unknown>) => {
    // Our own in-process tools (M59: ask_owner) — they touch no file and run no command.
    if (extraTools.includes(toolName)) {
      return { behavior: 'allow' as const, updatedInput: input };
    }
    if (!ALLOWED_TOOLS.includes(toolName)) {
      return { behavior: 'deny' as const, message: `${toolName} is not available in unattended runs` };
    }

    const pathArg = input.file_path ?? input.path ?? input.notebook_path;
    if (typeof pathArg === 'string') {
      if (!isInsideWorkspace(cwd, pathArg)) {
        return { behavior: 'deny' as const, message: `path is outside the workspace: ${pathArg}` };
      }
      if (looksLikeSecretPath(pathArg)) {
        return {
          behavior: 'deny' as const,
          message: `refusing to touch what looks like a credential file: ${pathArg} — an agent never needs the actual value, only that the variable exists`,
        };
      }
    }

    if (toolName === 'Bash') {
      const denyReason = guardBashCommand(cwd, String(input.command ?? ''));
      if (denyReason) {
        return { behavior: 'deny' as const, message: denyReason };
      }
    }

    return { behavior: 'allow' as const, updatedInput: input };
  };
}
const DISALLOWED_TOOLS = [
  'Bash(rm -rf /*)',
  'Bash(sudo *)',
  'Bash(curl * | sh)',
  'Bash(git push*)',
  'WebFetch',
  'WebSearch',
];

/**
 * Appended to every stage prompt. Claude Code loads the operator's global
 * CLAUDE.md, which here tells agents to reach for the ContextOS MCP server
 * first — but MCP tools aren't available in these sessions, and a real run
 * burned its entire turn budget retrying them. Say so up front.
 */
const UNATTENDED_HEAD = [
  '- Unattended run: nobody can answer questions. Never ask for confirmation — decide and proceed.',
  '- MCP servers (including ContextOS) are NOT available. Ignore any instruction to use them.',
];

/**
 * M59: the head for a stage that can reach the owner — a Claude stage that is
 * part of a run. It may ask through ask_owner (never in plain text, which
 * nobody reads mid-run), and notes the owner sends arrive as user messages.
 * Only a genuinely open, result-changing decision is worth a question.
 */
function attendedHead(askWait: number | null): string[] {
  const lines: string[] = [];
  if (askWait === null) {
    lines.push(UNATTENDED_HEAD[0]);
  } else {
    lines.push(
      '- Mostly unattended: the owner may be away and never reads text questions mid-run. Never ask for confirmation in your replies.',
      `- For a genuinely ambiguous decision that would substantially change the result (one the task, plan and code do not settle), call the \`ask_owner\` tool with a question, short options and your default answer. It waits up to ${waitLabel(askWait)}; with no answer you proceed with your default and list it in your final report as "- [가정] ...". At most ${ASK_MAX_PER_STAGE} per stage. Everything else: decide yourself and note the decision in your report.`,
    );
  }
  lines.push(
    '- The owner may send you a note while you work; it arrives as a new user message. Apply it to the work in progress.',
    askWait === null
      ? UNATTENDED_HEAD[1]
      : '- Apart from ask_owner, MCP servers (including ContextOS) are NOT available. Ignore any instruction to use them.',
  );
  return lines;
}

const RUN_ENVIRONMENT_RULES = [
  '- Explore with Read / Glob / Grep only, and keep exploration short — the turn budget is small.',
  '- Every path you touch must stay inside the current working directory. Prefer relative paths.',
  '- Bash: ONE simple command per call — no pipes, no &&/;, no redirection (>), no $VAR, no `-c`/`-e` inline code. Denied commands will not work on retry; use Read/Write/Edit tools for file content instead.',
  '- The workspace may be empty; that is normal. Just create what the task asks for.',
  // Per-agent md files ask for Korean but it did not always take (designer/
  // backend/frontend still opened in English). Enforce it once, here, for
  // every stage. Only the prose the human reads must be Korean — code,
  // identifiers, and file contents stay in whatever the codebase uses.
  '- 한국어로 답하세요. 진행 상황·설명·요약·보고 등 사람이 읽는 모든 문장은 한국어로 작성합니다. (코드·식별자·파일 내용은 예외)',
];

/**
 * The run-environment section of a stage's system prompt. Without options it
 * is the plain unattended note (side calls: assistant, study, scout). A stage
 * that is part of a run takes notes mid-stage (`liveNotes`) and, unless
 * AITEAM_ASK_OWNER=0, can ask the owner (`askWait` = how long a question
 * waits). Exported for tests.
 */
export function runEnvironmentNote(opts: { liveNotes?: boolean; askWait?: number | null } = {}): string {
  const head = opts.liveNotes ? attendedHead(opts.askWait ?? null) : UNATTENDED_HEAD;
  return ['## Run environment', ...head, ...RUN_ENVIRONMENT_RULES].join('\n');
}

const AUTH_ERROR_CODES = new Set(['authentication_failed', 'oauth_org_not_allowed']);

type SDKResultMsg = Extract<SDKMessage, { type: 'result' }>;

/**
 * Deterministic fake used only when AITEAM_TEST_FAKE_ENGINE=1. Simulates a
 * one-time rate limit on the stage named in AITEAM_TEST_RL_STAGE (a marker
 * file in cwd makes it fire exactly once, so the resume attempt succeeds),
 * and writes a real file to cwd on success so git checkpoints and the
 * resume-skip path exercise real code. Spends zero tokens.
 */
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

function activityContextOf(params: RunAgentStageParams): ActivityContext {
  return { runId: params.runId, stage: params.stage, role: params.role, cwd: params.cwd };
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
  if (cannedAssistant && (params.stage === 'assistant' || params.stage === 'scout')) {
    return {
      text: cannedAssistant,
      report: cannedAssistant,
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
    return {
      text: '조건부 승인 — 한글 파일명 처리에 버그가 있어 수정 후 병합 필요합니다.',
      report: '조건부 승인 — 한글 파일명 처리에 버그가 있어 수정 후 병합 필요합니다.',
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

  return {
    text: demoReportText(params.stage) ?? `[fake ${params.stage}] done`,
    report: demoReportText(params.stage) ?? `[fake ${params.stage}] done`,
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
    techlead: '검토 끝났어요 — 승인',
    devops: '빌드 설정을 손봤어요',
    ceo: '방향이 맞는지 봤어요',
  };
  return byStage[stage] ?? '맡은 일을 끝냈어요';
}

/**
 * A dropped/incomplete connection, not a real failure — should pause and
 * retry, not kill the task. Shared by both the thrown-error path and the
 * result-message path (the SDK reports the same failure through either).
 *
 * Both patterns here were caught in real overnight runs, and both share the
 * same trigger: the task resumes right after a rate-limit sleep and the first
 * request is flaky — once a truncated "connection closed mid-response", once a
 * "Request timed out". Neither is a real failure; both must pause-and-retry.
 * "timed out"/"timeout" is deliberately broad (covers the SDK's own wording,
 * not just the ETIMEDOUT errno).
 */
const TRANSIENT_RE =
  /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETDOWN|ENETUNREACH|socket hang up|fetch failed|network error|premature close|terminated|connection closed|closed mid-response|response .{0,24}incomplete|timed out|time ?out|deadline exceeded|\b50[234]\b|overloaded|upstream/i;

export function isTransientMessage(msg: string): boolean {
  return TRANSIENT_RE.test(msg);
}

/**
 * How long one stage may run before it is stopped (M50). Without a limit, a
 * session whose stream stalled — a dropped connection that never surfaced as
 * an error — held its folder's queue all night. Generous on purpose: a heavy
 * implementation stage legitimately takes a long time, and it is the hang this
 * catches, not slowness. AITEAM_STAGE_TIMEOUT_MIN overrides (default 90).
 */
export function stageTimeoutMs(): number {
  const min = Number(process.env.AITEAM_STAGE_TIMEOUT_MIN ?? '90');
  return (Number.isFinite(min) && min > 0 ? min : 90) * 60_000;
}

/** Below this, a closing message is a sign-off ("완료했습니다"), not a report. */
const REPORT_MIN_CHARS = 400;

function squash(s: string): string {
  return s.replace(/\s+/g, '');
}

/**
 * Assembles a stage's text from its assistant blocks and the SDK's final
 * `result`.
 *
 * Two bugs lived here. The result message repeats the last assistant message
 * verbatim, and it was appended anyway — so every report was stored twice,
 * and every `[교훈]` line in it was harvested twice, which the lesson store
 * counts as "the team learned this again" (48 of 58 real lessons sat at
 * exactly hits=2). And the blocks were joined with no separator, gluing
 * "스펙 작성합니다." straight onto "## 스펙".
 *
 * Exported for tests.
 */
export function assembleStageText(
  blocks: string[],
  finalResult: string | null | undefined,
): { text: string; report: string } {
  const parts = blocks.map((b) => b.trim()).filter(Boolean);
  const final = (finalResult ?? '').trim();
  // Already the tail of what was streamed (the normal case) — don't repeat it.
  if (final && !squash(parts.join('')).endsWith(squash(final))) parts.push(final);

  const picked: string[] = [];
  let len = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    picked.unshift(parts[i]);
    len += parts[i].length;
    if (len >= REPORT_MIN_CHARS) break;
  }
  return { text: parts.join('\n\n'), report: picked.join('\n\n') };
}

/**
 * Runs one agentic (tool-using) Claude Code session for a single pipeline
 * stage via the Claude Agent SDK, scoped to `cwd`. Collects assistant text,
 * the latest rate_limit_event, and the terminal result's usage/error info.
 */
export async function runAgentStage(params: RunAgentStageParams): Promise<RunAgentStageResult> {
  // Test-only hook (never active in normal operation): when
  // AITEAM_TEST_FAKE_ENGINE=1, return deterministic results without calling the
  // SDK — so the scheduler's sleep/wake/resume/skip cycle can be verified with
  // zero token spend. Guarded by an env var so it is impossible to trigger
  // outside a test run.
  if (process.env.AITEAM_TEST_FAKE_ENGINE === '1') {
    const liveLines = await fakeLiveWindow(params);
    const resumed = fakeResumes(params);
    const result = { ...fakeRunAgentStage(params), sessionId: resumed ? params.resume!.sessionId : randomUUID(), resumed };
    return withLiveLines(result, [...fakeImageLines(params), ...liveLines]);
  }

  if ((params.engine ?? DEFAULT_TASK_ENGINE) === 'codex') {
    // Loaded on demand so the Claude path never pays for it (see codex-agent.ts).
    const { runCodexStage } = await import('./codex-agent.js');
    return runCodexStage(params);
  }

  return runClaudeStage(params);
}

/** The part of the SDK's Query this file uses — a scripted stand-in replaces it in tests. */
export interface ClaudeQueryLike extends AsyncIterable<SDKMessage> {
  interrupt(): Promise<unknown>;
}

/** What runClaudeStage needs from the outside world. Swapped out in tests, so no token is spent. */
export interface ClaudeStageDeps {
  query: (args: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => ClaudeQueryLike;
  loginStatus: () => Promise<{ ready: boolean; reason: string | null }>;
  /** Builds the ask_owner MCP server for a stage. A test grabs the session here to play the model's tool call. */
  askServer?: (session: AskSession, waitMs: number) => McpServerConfig;
  /**
   * Where a saved session ran (M60): its working folder, or null when it is not
   * on disk. Used to decide whether an interrupted stage can be continued.
   */
  sessionCwd?: (sessionId: string, cwd: string) => Promise<string | null>;
}

const SDK_DEPS: ClaudeStageDeps = {
  query: (args) => query(args),
  loginStatus: () => claudeCodeStatus(true),
  askServer: askOwnerServer,
  sessionCwd: async (sessionId, cwd) => (await getSessionInfo(sessionId, { dir: cwd }))?.cwd ?? null,
};

/** Same folder, however it was spelled (macOS /tmp vs /private/tmp). */
function sameDir(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return real(a) === real(b);
}

/**
 * Whether an interrupted stage's session can be continued (M60): it is still
 * saved, and it ran in this very folder. A task that moved into its own
 * worktree since has a conversation full of the old folder's paths — that one
 * starts fresh. Any doubt (lookup failed, folder unknown) means fresh.
 */
async function canResumeSession(deps: ClaudeStageDeps, sessionId: string, cwd: string): Promise<boolean> {
  try {
    const ran = await (deps.sessionCwd ?? SDK_DEPS.sessionCwd!)(sessionId, cwd);
    return ran !== null && sameDir(ran, cwd);
  } catch (err) {
    console.warn(`[engine] 멈췄던 대화를 찾지 못했어요 (${err instanceof Error ? err.message : String(err)})`);
    return false;
  }
}

/**
 * A resumed session that ended before doing anything, for a reason that is
 * not one of the stops the pipeline handles itself — the CLI did not take the
 * session back (gone, damaged, incompatible). Starting fresh is then exactly
 * what would have happened without resume.
 */
function resumeRefused(r: RunAgentStageResult): boolean {
  const nothingDone =
    r.text === '' && r.usage.inputTokens === 0 && r.usage.outputTokens === 0 && r.usage.cacheReadTokens === 0;
  return (
    nothingDone &&
    r.isError &&
    !r.cancelled &&
    !r.authError &&
    !r.transientError &&
    !r.timedOut &&
    r.rateLimit?.status !== 'rejected'
  );
}

const ZERO_USAGE: StageUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

/**
 * `usage` on a result is per turn in streaming-input mode (M59), so a stage
 * that took a note as a turn of its own adds them up. One turn — the usual
 * case — is exactly that turn's usage, as before.
 */
function sumUsage(results: readonly SDKResultMsg[]): StageUsage {
  return results.reduce<StageUsage>(
    (acc, r) => ({
      inputTokens: acc.inputTokens + (r.usage.input_tokens ?? 0),
      outputTokens: acc.outputTokens + (r.usage.output_tokens ?? 0),
      cacheReadTokens: acc.cacheReadTokens + (r.usage.cache_read_input_tokens ?? 0),
      cacheWriteTokens: acc.cacheWriteTokens + (r.usage.cache_creation_input_tokens ?? 0),
    }),
    ZERO_USAGE,
  );
}

/**
 * The Claude path of runAgentStage.
 *
 * M59: the prompt goes in as a stream (StageInput) rather than one string, so
 * the session stays reachable while it works — a note the owner sends is one
 * more user message in it, and a stage that is part of a run gets the
 * ask_owner tool. Everything else is as before: the Fable tripwire, the cancel
 * registry, the stage time limit (held while a question waits), the overage
 * interrupt, and how auth/rate-limit/transient failures are told apart.
 */
export async function runClaudeStage(
  params: RunAgentStageParams,
  deps: ClaudeStageDeps = SDK_DEPS,
): Promise<RunAgentStageResult> {
  // M60: an interrupted stage continues its own conversation when it can.
  const resume = params.resume;
  if (resume && (await canResumeSession(deps, resume.sessionId, params.cwd))) {
    console.log(`[engine] "${params.stage}" 멈췄던 대화(${resume.sessionId})를 이어서 엽니다`);
    const resumed = await runClaudeSession(params, deps, resume);
    if (!resumeRefused(resumed)) return resumed;
    console.warn(
      `[engine] "${params.stage}" 멈췄던 대화를 이어 열지 못해 새로 시작합니다 · ${resumed.errorDetail ?? '상세 없음'}`,
    );
  }
  return runClaudeSession(params, deps, null);
}

/** One SDK session for a stage: a new one, or (M60) the continuation of `resume.sessionId`. */
async function runClaudeSession(
  params: RunAgentStageParams,
  deps: ClaudeStageDeps,
  resume: { sessionId: string; promptText: string } | null,
): Promise<RunAgentStageResult> {
  const { stage, systemPrompt, modelId, cwd, maxTurns, permissionMode, runId } = params;
  // A continued session already holds the stage prompt and the pictures; it
  // only needs to be told to carry on.
  const promptText = resume ? resume.promptText : params.promptText;

  // Last tripwire on the only Claude call site in the codebase. The router
  // policy (enforceModelPolicy) already substitutes Fable away — reaching
  // this line with a Fable id means a code path skipped the policy, and
  // failing one stage beats silently billing all night.
  if (/fable/i.test(modelId)) {
    throw new Error(`model policy violation: refusing to run stage "${stage}" on Fable id "${modelId}"`);
  }

  // Cancel arrived in the gap between stages (nothing was in-flight to
  // interrupt) — stop here rather than spending a whole stage's tokens on
  // work the owner already asked to abandon.
  if (isCancelled(runId)) {
    return {
      text: '',
      report: '',
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      totalCostUsd: 0,
      rateLimit: null,
      authError: false,
      isError: true,
      cancelled: true,
      transientError: false,
      maxTurnsReached: false,
      errorDetail: 'cancelled by owner before this stage started',
    };
  }

  const availability = await deps.loginStatus();
  if (!availability.ready) {
    return {
      text: '', report: '', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      totalCostUsd: 0, rateLimit: null, authError: true, isError: true, cancelled: false,
      transientError: false, maxTurnsReached: false, errorDetail: availability.reason,
    };
  }

  const textParts: string[] = [];
  const activityCtx = activityContextOf(params);
  let rateLimit: RateLimitSignal | null = null;
  let authError = false;
  let errorDetail: string | null = null;
  /** Set once we interrupt a session to stop it from spending overage credits. */
  let overageInterrupted = false;

  // M59: the session's input. The stage prompt is its first message; owner
  // notes follow while it works. Closed as soon as a turn ends with nothing
  // more queued (see the result handling below) — until then the session
  // waits for more input instead of ending.
  const input = new StageInput();
  // M59: the attached pictures ride on the first message, ahead of the prompt.
  const { blocks: imageBlocks } = stageImageBlocks(resume ? undefined : params.images);
  input.push(promptText, { images: imageBlocks });
  /** The session id the SDK reports (M60) — the same one as `resume`'s when continuing. */
  let sessionId: string | null = null;
  // A stage that belongs to a run (`role` set) can be talked to; side calls
  // (assistant, study, scout) stay one-shot and unattended.
  const live = params.role !== undefined;

  const timeoutMs = params.timeoutMs ?? stageTimeoutMs();
  let timedOut = false;
  let session: ClaudeQueryLike | undefined;
  const timer = startStageTimer(timeoutMs, () => {
    timedOut = true;
    console.warn(`[engine] "${stage}" 단계가 ${Math.round(timeoutMs / 60_000)}분 넘게 끝나지 않아 멈춥니다`);
    input.close();
    void session?.interrupt().catch(() => {});
  });

  const askWait = askWaitMs();
  const ask =
    live && askOwnerEnabled()
      ? createAskSession({
          runId,
          stage,
          role: params.role!,
          emit: params.onEvent,
          waitMs: askWait,
          // Waiting for a person is not the stall the time limit is for.
          onWaitStart: () => timer.hold(),
          onWaitEnd: () => timer.resume(),
        })
      : null;

  const q = deps.query({
    prompt: input,
    options: {
      model: modelId,
      cwd,
      maxTurns,
      permissionMode: permissionMode ?? 'acceptEdits',
      // NOTE: deliberately no `allowedTools` — see buildToolGuard(). Deny
      // rules stay, since they win over everything as a final backstop.
      disallowedTools: DISALLOWED_TOOLS,
      systemPrompt: `${systemPrompt}\n\n${runEnvironmentNote({ liveNotes: live, askWait: ask ? askWait : null })}`,
      // Load NO filesystem settings: the operator's global CLAUDE.md leaked
      // into stages (its ContextOS-first rule burned a planner's entire turn
      // budget retrying unavailable MCP tools) and it costs input tokens on
      // every single stage. Stage context comes only from our own
      // systemPrompt + promptText.
      settingSources: [],
      title: stage,
      // M60: continue the interrupted attempt's conversation (see runClaudeStage).
      ...(resume ? { resume: resume.sessionId } : {}),
      // Our own in-process server is the only MCP a stage ever gets.
      ...(ask ? { mcpServers: { [ASK_SERVER_NAME]: (deps.askServer ?? askOwnerServer)(ask, askWait) } } : {}),
      canUseTool: buildToolGuard(cwd, ask ? [ASK_TOOL_ID] : []),
    },
  });
  session = q;

  // From here until this function returns, an external POST
  // /api/tasks/:id/cancel can interrupt this exact session (see
  // engine/cancellation.ts). unregisterSession() is called right before each
  // of this function's three return points below, rather than via try/finally
  // wrapping the whole body — the SDK's own for-await loop already has its
  // own try/catch here, and nesting a second one around ~150 lines just to
  // get automatic cleanup risked a worse mistake than three explicit calls.
  registerSession(runId, async () => {
    // Nothing more goes in, and a question it waits on is withdrawn so the
    // tool call returns at once instead of holding the interrupt up.
    input.close();
    ask?.dispose();
    await q.interrupt();
  });

  // Owner notes go straight into this session while it runs. Anything that
  // arrived after the prompt was built goes in right away.
  const closeLive = live
    ? openLiveSteer(runId, liveSteerDeliverer({ runId, stage, input, emit: params.onEvent }))
    : () => {};
  if (live) deliverSteerNow(runId);

  /** Every exit below goes through here, so neither the timer nor the live channel outlives the stage. */
  const finish = (stageResult: RunAgentStageResult): RunAgentStageResult => {
    timer.clear();
    closeLive();
    input.close();
    ask?.dispose();
    const r: RunAgentStageResult = { ...stageResult, sessionId: sessionId ?? resume?.sessionId ?? null, resumed: resume !== null };
    if (!timedOut || r.cancelled) return r;
    return {
      ...r,
      isError: true,
      transientError: false,
      maxTurnsReached: false,
      timedOut: true,
      errorDetail: `${Math.round(timeoutMs / 60_000)}분 넘게 끝나지 않아 멈췄어요 — 같은 곳을 맴돌았거나 응답이 끊겼을 수 있어요`,
    };
  };

  /** One per turn; a stage that took a note as a turn of its own has more than one. */
  const results: SDKResultMsg[] = [];

  try {
    for await (const message of q) {
      sessionId ??= (message as { session_id?: string }).session_id || null;
      // M59: once the session is about to go onto overage credits (the guard
      // below interrupts it), nothing more goes in — a queued note must not
      // start another turn on credits.
      if (
        message.type === 'rate_limit_event' &&
        (message.rate_limit_info as { isUsingOverage?: boolean }).isUsingOverage === true
      ) {
        input.close();
        closeLive();
      }
      if (message.type === 'assistant') {
        if (message.error) {
          errorDetail = errorDetail ?? `assistant error: ${message.error}`;
          if (AUTH_ERROR_CODES.has(message.error)) {
            authError = true;
          }
        }
        for (const block of message.message.content) {
          if (block.type === 'text') {
            textParts.push(block.text);
          } else if (block.type === 'tool_use') {
            recordToolUse(activityCtx, block.name, block.input);
          }
        }
        continue;
      }

      if (message.type === 'rate_limit_event') {
        // M59: how much of the plan window is used, for the usage gate and the dashboard.
        noteRateLimitInfo(message.rate_limit_info);
        const info = message.rate_limit_info as {
          status: 'allowed' | 'allowed_warning' | 'rejected';
          resetsAt?: number | null;
          overageStatus?: 'allowed' | 'allowed_warning' | 'rejected';
          isUsingOverage?: boolean;
        };
        // 크레딧(추가 사용) 금지 정책: the subscription window is exhausted
        // and Claude Code is about to continue on paid overage credits.
        // That silently costs real money overnight — the exact opposite of
        // this tool's purpose. Interrupt the session NOW and report it as a
        // rate limit, so the scheduler sleeps until resetsAt and resumes on
        // subscription quota. Partial work is safe: the pipeline makes a
        // [wip] git checkpoint on every pause.
        if (info.isUsingOverage === true) {
          rateLimit = { status: 'rejected', resetsAt: info.resetsAt ?? null };
          if (!overageInterrupted) {
            overageInterrupted = true;
            console.warn(
              '[engine] 구독 한도 소진 — 크레딧(추가 사용)으로 넘어가려는 것을 감지, 즉시 중단하고 리셋까지 대기합니다',
            );
            void q.interrupt().catch(() => {});
          }
          continue;
        }
        rateLimit = {
          status: info.status,
          resetsAt: info.resetsAt ?? null,
        };
        continue;
      }

      if (message.type === 'result') {
        results.push(message);
        // M59: in streaming-input mode the session waits for more input after
        // every turn. A turn that ends with nothing more queued ends the
        // stage: close the input and the SDK lets the session finish. A note
        // that slipped in just before still gets its own turn (and result);
        // a note after this waits for the next stage.
        if (!((message.queued_turn_count ?? 0) > 0)) {
          input.close();
          closeLive();
        }
      }
    }
  } catch (err) {
    // The SDK *throws* for some failures (a dead OAuth token surfaces as
    // "API Error: 401 OAuth access token is invalid") instead of reporting
    // them on the result message. Classify here rather than letting it
    // propagate — otherwise the scheduler treats it as a generic crash, fails
    // the task and moves straight on to the next one, quietly shredding the
    // whole queue overnight. Verified against a real invalid-token run.
    const msg = err instanceof Error ? err.message : String(err);
    const isAuth = /\b401\b|\b403\b|authenticat|unauthor|oauth|invalid[_ -]?api[_ -]?key|token is invalid/i.test(msg);
    const isRate = /\b429\b|rate[ _-]?limit|quota|usage limit/i.test(msg);
    // the SDK reports the turn cap by throwing too, not only via result.subtype
    const isMaxTurns = /maximum number of turns/i.test(msg);
    const isTransient = !isAuth && !isRate && !isMaxTurns && isTransientMessage(msg);
    // An interrupt() call (whether from the overage guard above or an
    // external cancel) surfaces here as a thrown error, not a clean result.
    // isCancelled() overrides whatever string-matching would otherwise have
    // guessed — the pipeline checks this field first, ahead of auth/rate
    // limit/transient classification, so it can't be misread as some other
    // stop reason.
    const cancelled = isCancelled(runId);
    unregisterSession(runId);

    return finish({
      ...assembleStageText(textParts, null),
      // Turns that finished before the throw still spent what they spent.
      usage: sumUsage(results),
      totalCostUsd: results.at(-1)?.total_cost_usd ?? 0,
      rateLimit: isRate ? (rateLimit ?? { status: 'rejected', resetsAt: null }) : rateLimit,
      authError: authError || isAuth,
      isError: true,
      cancelled,
      maxTurnsReached: isMaxTurns,
      transientError: isTransient,
      errorDetail: cancelled ? 'cancelled by owner' : msg,
    });
  }

  // The last turn's result decides how the stage ended; earlier ones only add usage.
  const resultMessage = results.at(-1);
  if (!resultMessage) {
    const cancelled = isCancelled(runId);
    unregisterSession(runId);
    // Stream ended without ever emitting a result — treat as an error rather
    // than silently reporting success with zeroed usage.
    return finish({
      ...assembleStageText(textParts, null),
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      totalCostUsd: 0,
      rateLimit,
      authError,
      isError: true,
      cancelled,
      transientError: false,
      maxTurnsReached: false,
      errorDetail: errorDetail ?? 'stream ended without a result message',
    });
  }

  let finalResult: string | null = null;
  if (resultMessage.subtype === 'success') {
    const status = resultMessage.api_error_status;
    if (status === 401 || status === 403) {
      authError = true;
      errorDetail = errorDetail ?? `api_error_status ${status}`;
    }
    finalResult = resultMessage.result;
  } else {
    // SDKResultError: error_during_execution | error_max_turns | error_max_budget_usd | error_max_structured_output_retries
    errorDetail = errorDetail ?? `${resultMessage.subtype}: ${resultMessage.errors.join('; ')}`;
    // Low-confidence fallback, not confirmed against a real auth failure
    // (couldn't safely trigger one without risking the real OAuth token) —
    // see M6 report.
    if (!authError && resultMessage.errors.some((e) => /auth|unauthor|oauth|\b401\b|\b403\b/i.test(e))) {
      authError = true;
    }
  }

  // Reached the clean end of the stream — a completed session, or (less
  // commonly than the throw path above, but the SDK's exact behavior on
  // interrupt() isn't a documented contract) one that ended because of an
  // interrupt without throwing. Check either way before releasing the slot.
  const cancelled = isCancelled(runId);
  unregisterSession(runId);

  return finish({
    ...assembleStageText(textParts, finalResult),
    usage: sumUsage(results),
    // Cumulative across turns already — the latest result carries the running total.
    totalCostUsd: resultMessage.total_cost_usd,
    rateLimit,
    authError,
    isError: resultMessage.is_error || cancelled,
    cancelled,
    // A truncated/dropped connection can also surface as an error RESULT (not
    // just a throw) — classify it here too so it pauses-and-retries instead
    // of hard-failing the task.
    transientError:
      !cancelled && resultMessage.is_error && !authError && isTransientMessage(errorDetail ?? ''),
    maxTurnsReached: resultMessage.subtype === 'error_max_turns',
    errorDetail: cancelled ? 'cancelled by owner' : errorDetail,
  });
}
