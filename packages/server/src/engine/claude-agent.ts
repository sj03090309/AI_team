import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { query, type Options, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';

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
   * Not in the coordinator's literal function-signature shorthand, but
   * required by M6 item 7 (per-stage permissionMode from the preset) — added
   * as an extra optional param, defaulting to 'acceptEdits'. Flagged in the
   * M6 report as a resolved inconsistency between the two instructions.
   */
  permissionMode?: PermissionMode;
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
  text: string;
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
  /** Best-effort extra context when authError/isError is true; null when the stage succeeded cleanly. */
  errorDetail: string | null;
}

/**
 * Triple-defense unattended permission config (see PLAN-DELTA-real-files.md
 * section 2): cwd scoping (SDK-native, applies to acceptEdits automatically),
 * a fixed allow/deny tool list (deny rules win over permissionMode, even
 * bypassPermissions — used here as a hard safety net regardless of which
 * permissionMode a given stage uses), and an auto-deny canUseTool fallback so
 * an unattended run can never block on an interactive permission prompt.
 */
const ALLOWED_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'];
const DISALLOWED_TOOLS = [
  'Bash(rm -rf /*)',
  'Bash(sudo *)',
  'Bash(curl * | sh)',
  'Bash(git push*)',
  'WebFetch',
  'WebSearch',
];

const AUTH_ERROR_CODES = new Set(['authentication_failed', 'oauth_org_not_allowed']);

type SDKResultMsg = Extract<SDKMessage, { type: 'result' }>;

/**
 * Deterministic fake used only when AITEAM_TEST_FAKE_ENGINE=1. Simulates a
 * one-time rate limit on the stage named in AITEAM_TEST_RL_STAGE (a marker
 * file in cwd makes it fire exactly once, so the resume attempt succeeds),
 * and writes a real file to cwd on success so git checkpoints and the
 * resume-skip path exercise real code. Spends zero tokens.
 */
function fakeRunAgentStage(params: RunAgentStageParams): RunAgentStageResult {
  const zeroUsage: StageUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  const rlStage = process.env.AITEAM_TEST_RL_STAGE;
  const marker = join(params.cwd, `.faketest-rl-${params.stage}`);

  if (rlStage && params.stage === rlStage && !existsSync(marker)) {
    writeFileSync(marker, 'seen'); // so the resume attempt of this stage succeeds
    const secs = Number(process.env.AITEAM_TEST_RL_RESET_SECS ?? '3');
    return {
      text: '',
      usage: zeroUsage,
      totalCostUsd: 0,
      rateLimit: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + secs },
      authError: false,
      isError: false,
      errorDetail: null,
    };
  }

  writeFileSync(join(params.cwd, `${params.stage}.txt`), `[fake ${params.stage}] ${params.promptText.slice(0, 40)}\n`);
  return {
    text: `[fake ${params.stage}] done`,
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    totalCostUsd: 0,
    rateLimit: { status: 'allowed', resetsAt: null },
    authError: false,
    isError: false,
    errorDetail: null,
  };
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
    return fakeRunAgentStage(params);
  }

  const { stage, systemPrompt, promptText, modelId, cwd, maxTurns, permissionMode } = params;

  const textParts: string[] = [];
  let rateLimit: RateLimitSignal | null = null;
  let authError = false;
  let errorDetail: string | null = null;

  const q = query({
    prompt: promptText,
    options: {
      model: modelId,
      cwd,
      maxTurns,
      permissionMode: permissionMode ?? 'acceptEdits',
      allowedTools: ALLOWED_TOOLS,
      disallowedTools: DISALLOWED_TOOLS,
      systemPrompt,
      title: stage,
      // Auto-deny anything not already resolved by the mode/allow/deny rules
      // above, so an unattended run can never sit blocked on a prompt.
      canUseTool: async () => ({ behavior: 'deny', message: 'unattended session: auto-denied' }),
    },
  });

  let resultMessage: SDKResultMsg | undefined;

  for await (const message of q) {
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
        }
      }
      continue;
    }

    if (message.type === 'rate_limit_event') {
      rateLimit = {
        status: message.rate_limit_info.status,
        resetsAt: message.rate_limit_info.resetsAt ?? null,
      };
      continue;
    }

    if (message.type === 'result') {
      resultMessage = message;
    }
  }

  if (!resultMessage) {
    // Stream ended without ever emitting a result — treat as an error rather
    // than silently reporting success with zeroed usage.
    return {
      text: textParts.join(''),
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      totalCostUsd: 0,
      rateLimit,
      authError,
      isError: true,
      errorDetail: errorDetail ?? 'stream ended without a result message',
    };
  }

  if (resultMessage.subtype === 'success') {
    const status = resultMessage.api_error_status;
    if (status === 401 || status === 403) {
      authError = true;
      errorDetail = errorDetail ?? `api_error_status ${status}`;
    }
    if (resultMessage.result) {
      textParts.push(resultMessage.result);
    }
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

  return {
    text: textParts.join(''),
    usage: {
      inputTokens: resultMessage.usage.input_tokens,
      outputTokens: resultMessage.usage.output_tokens,
      cacheReadTokens: resultMessage.usage.cache_read_input_tokens,
      cacheWriteTokens: resultMessage.usage.cache_creation_input_tokens,
    },
    totalCostUsd: resultMessage.total_cost_usd,
    rateLimit,
    authError,
    isError: resultMessage.is_error,
    errorDetail,
  };
}
