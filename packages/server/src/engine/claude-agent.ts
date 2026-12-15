import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  getSessionInfo,
  query,
  type HookCallback,
  type McpServerConfig,
  type Options,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { isCancelled, registerSession, unregisterSession } from './cancellation.js';
import { DEFAULT_TASK_ENGINE, type TaskEngine, type WsEvent } from '@aiteam/shared';
import type { StageImage } from '../attachments/index.js';
import { samePath } from '../paths.js';
import { agentEnv, isServerData, isUnder, projectPaths, realPath } from '../security/sandbox.js';
import { looksLikeSecretPath } from '../security/secret-paths.js';
import { recordToolUse, type ActivityContext } from './activity.js';
import {
  ASK_MAX_PER_STAGE,
  ASK_SERVER_NAME,
  ASK_TOOL_ID,
  askOwnerEnabled,
  askOwnerServer,
  askWaitMs,
  createAskSession,
  waitLabel,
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
   * Side calls that are not part of a run (assistant, study) leave it
   * unset and are not logged.
   */
  role?: string;
  /** The workload tier the router picked — Codex maps it to reasoning effort. */
  tier?: 'opus' | 'sonnet';
  /**
   * Stall limit for this one call, overriding stageTimeoutMs(). For short
   * side calls whose hang should not hold for the 90 minutes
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
   * was seen. Only 'rejected' means "must pause" ('allowed_warning' is a
   * request that went through): a warning never replaces an earlier rejection,
   * and a stage that failed on the limit is reported as 'rejected' even when
   * the last event was only a warning.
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
 * What a session is offered. Without a list Claude Code also gives schedulers,
 * subagents and remote triggers. Glob and Grep stay off as they were: a Grep
 * reads every matching file, `.env` included, past the path check.
 */
const SESSION_TOOLS = ['Read', 'Edit', 'Write', 'Bash'];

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
 * Running project code (npm test, node script.js) executes whatever that code
 * does: a string filter cannot hold that, the OS sandbox around every command
 * does (security/sandbox.ts). This guard stops direct destructive commands and
 * prompt-injection one-liners before they get that far.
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

  // find can run or write things the allowlist never saw: -exec/-execdir/-ok/
  // -okdir start any program, -delete removes, -fprint* / -fls write files.
  if (head === 'find') {
    const bad = tokens.find((t) => FIND_DANGEROUS_ACTIONS.has(t));
    if (bad) return `find ${bad} is not permitted — it can run or write outside the allowlist`;
  }

  // awk's system() runs any shell command (getline/pipes need `|`, `<` — already
  // refused above as shell metacharacters).
  if (head === 'awk' && /system\s*\(/.test(command)) {
    return 'awk system() is not permitted — it runs arbitrary shell commands';
  }

  // Any token that looks like a path (absolute, ~, or containing ..) must
  // resolve inside the workspace. Relative names like "install" resolve
  // inside cwd and pass untouched. An option's attached value counts too
  // (`--output=/etc/x`, `-o/home/me/x`, `-I../x`).
  for (const raw of tokens.slice(1)) {
    const t = optionValue(raw);
    if (t === '') continue;
    const looksPathy = t.startsWith('/') || t.startsWith('~') || t.includes('..');
    if (!looksPathy) continue;
    const expanded = t.startsWith('~') ? join(homedir(), t.slice(1).replace(/^\//, '')) : t;
    if (!isInsideWorkspace(cwd, expanded)) {
      return `path is outside the workspace: ${raw}`;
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

/** find actions that execute programs or write/delete files. */
const FIND_DANGEROUS_ACTIONS = new Set([
  '-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls',
]);

/**
 * The part of a token the path check should look at. A plain argument is
 * itself; an option contributes only a value attached to it: whatever follows
 * `=` (`--out=/x`) or, for a short option, the text after the letter (`-o/x`,
 * `-I../x`). A bare flag (`-rf`, `--force`) has none, so returns ''.
 */
function optionValue(t: string): string {
  if (!t.startsWith('-')) return t;
  if (t.startsWith('--')) {
    const eq = t.indexOf('=');
    return eq === -1 ? '' : t.slice(eq + 1);
  }
  const attached = t.slice(2);
  const eq = attached.indexOf('=');
  return eq === -1 ? attached : attached.slice(eq + 1);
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
const WRITE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit']);

/**
 * Why a file tool may not touch `pathArg`, or null. Judged on where the path
 * really leads: a link inside the folder can point anywhere, and the file tools
 * run outside the sandbox that holds the agent's commands.
 */
export function guardFilePath(cwd: string, pathArg: string, writes: boolean, hookDirs: string[] = []): string | null {
  const root = realPath(cwd);
  const spelled = pathArg === '~' || pathArg.startsWith('~/') ? join(homedir(), pathArg.slice(1)) : pathArg;
  const target = realPath(resolve(cwd, spelled));
  if (!isUnder(root, target)) return `path is outside the workspace: ${pathArg}`;
  if (looksLikeSecretPath(pathArg) || looksLikeSecretPath(target) || isServerData(target)) {
    return `refusing to touch what looks like a credential file: ${pathArg} — an agent never needs the actual value, only that the variable exists`;
  }
  if (!writes) return null;
  // Files that run later, outside any sandbox, and that no diff shows the owner.
  const parts = relative(root, target).toLowerCase().split(sep);
  if (parts.includes('.git') || hookDirs.some((dir) => isUnder(dir, target))) {
    return `refusing to write into git's own files: ${pathArg} — use git commands instead`;
  }
  if (parts.includes('.claude') || parts.includes('.codex')) {
    return `refusing to write the owner's Claude or Codex settings: ${pathArg}`;
  }
  return null;
}

/**
 * Claude Code approves some calls by itself (reads in the folder, read-only
 * commands) without asking `canUseTool`. A PreToolUse hook sees every call.
 */
function guardHook(guard: ReturnType<typeof buildToolGuard>): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const verdict = await guard(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>);
    if (verdict.behavior !== 'deny') return {};
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: verdict.message,
      },
    };
  };
}

/**
 * Settings every session gets over its own defaults: no classifier approves
 * calls in our place (plan mode would use one), and Claude Code's file tools
 * refuse paths outside the folder, links followed.
 */
const AGENT_SETTINGS = {
  useAutoModeDuringPlan: false,
  permissions: {
    disableAutoMode: 'disable' as const,
    blockReadsOutsideWorkingDirectories: true,
    blockWritesOutsideWorkingDirectories: true,
  },
};

function buildToolGuard(cwd: string, extraTools: readonly string[] = []) {
  const hookDirs = projectPaths(cwd).hookDirs;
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
      const denyReason = guardFilePath(cwd, pathArg, WRITE_TOOLS.has(toolName), hookDirs);
      if (denyReason) {
        return { behavior: 'deny' as const, message: denyReason };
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
 * is the plain unattended note (side calls: assistant, study). A stage
 * that is part of a run takes notes mid-stage (`liveNotes`) and, unless
 * AITEAM_ASK_OWNER=0, can ask the owner (`askWait` = how long a question
 * waits). Exported for tests.
 */
export function runEnvironmentNote(opts: { liveNotes?: boolean; askWait?: number | null } = {}): string {
  const head = opts.liveNotes ? attendedHead(opts.askWait ?? null) : UNATTENDED_HEAD;
  return ['## Run environment', ...head, ...RUN_ENVIRONMENT_RULES].join('\n');
}

const AUTH_ERROR_CODES = new Set(['authentication_failed', 'oauth_org_not_allowed']);
/** What an error says when the usage limit is what stopped the session. */
const RATE_ERROR_RE = /\b429\b|rate[ _-]?limit|quota|usage limit|hit your (\w+ )?limit/i;

type SDKResultMsg = Extract<SDKMessage, { type: 'result' }>;

export function activityContextOf(params: RunAgentStageParams): ActivityContext {
  return { runId: params.runId, stage: params.stage, role: params.role, cwd: params.cwd };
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
    const { runFakeAgentStage } = await import('./fake-engine.js');
    return runFakeAgentStage(params);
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

/**
 * Whether an interrupted stage's session can be continued (M60): it is still
 * saved, and it ran in this very folder. A task that moved into its own
 * worktree since has a conversation full of the old folder's paths — that one
 * starts fresh. Any doubt (lookup failed, folder unknown) means fresh.
 */
async function canResumeSession(deps: ClaudeStageDeps, sessionId: string, cwd: string): Promise<boolean> {
  try {
    const ran = await (deps.sessionCwd ?? SDK_DEPS.sessionCwd!)(sessionId, cwd);
    // Same folder, however it was spelled (macOS /tmp vs /private/tmp).
    return ran !== null && samePath(ran, cwd);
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
  /** Whether the latest assistant message was the usage limit's refusal. */
  let limitRefused = false;
  /**
   * The signal for a stage that failed on the limit. The reset time is kept
   * only from an event near or at the limit — an 'allowed' one says nothing
   * about when to try again, so the scheduler backs off instead.
   */
  const limitRejection = (): RateLimitSignal => ({
    status: 'rejected',
    // A warning's reset time is its window's (often the weekly one), not this
    // rejection's — a busy-server 429 would sleep for days. Without one: backoff.
    resetsAt: rateLimit?.status === 'rejected' ? rateLimit.resetsAt : null,
  });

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
  // (assistant, study) stay one-shot and unattended.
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

  const guard = buildToolGuard(cwd, ask ? [ASK_TOOL_ID] : []);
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
      // Only tools the guard knows exist in a session at all.
      tools: SESSION_TOOLS,
      settings: AGENT_SETTINGS,
      // The sandbox around the session's shell commands (security/sandbox.ts).
      env: agentEnv(cwd),
      hooks: { PreToolUse: [{ hooks: [guardHook(guard)] }] },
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
      canUseTool: guard,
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
        limitRefused = message.error === 'rate_limit';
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
        // The credit stop is final, and a warning does not undo a rejection:
        // the pipeline pauses only on 'rejected', so it must not be overwritten.
        if (overageInterrupted || (info.status === 'allowed_warning' && rateLimit?.status === 'rejected')) continue;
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
    const isRate = limitRefused || RATE_ERROR_RE.test(msg);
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
      rateLimit: isRate ? limitRejection() : rateLimit,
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

  // Ended in an error because of the limit: a rejection, whatever the last event said.
  const failedOnLimit =
    resultMessage.is_error &&
    !authError &&
    resultMessage.subtype !== 'error_max_turns' &&
    (limitRefused ||
      (resultMessage.subtype === 'success'
        ? resultMessage.api_error_status === 429
        : resultMessage.errors.some((e) => RATE_ERROR_RE.test(e))));

  return finish({
    ...assembleStageText(textParts, finalResult),
    usage: sumUsage(results),
    // Cumulative across turns already — the latest result carries the running total.
    totalCostUsd: resultMessage.total_cost_usd,
    rateLimit: failedOnLimit ? limitRejection() : rateLimit,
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
