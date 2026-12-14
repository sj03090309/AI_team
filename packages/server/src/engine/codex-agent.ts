import { isCancelled, registerSession, unregisterSession } from './cancellation.js';
import { codexCliLauncher, officialCodexLoginStatus, type CodexLogin } from './login-status.js';
import { createIsolatedCodexLauncher } from './codex-runtime.js';
import { recordCodexItem, type ActivityContext, type CodexItemLike } from './activity.js';
import {
  assembleStageText,
  isTransientMessage,
  stageTimeoutMs,
  type RateLimitSignal,
  type RunAgentStageParams,
  type RunAgentStageResult,
  type StageUsage,
} from './claude-agent.js';
import { codexPermissions, engineGitEnv } from '../security/sandbox.js';

/**
 * Codex as a second engine (M51), through the official @openai/codex-sdk —
 * which runs the bundled `codex exec` and streams its events, the same shape
 * as the Claude Agent SDK's query().
 *
 * The rules are the Claude engine's, translated:
 *
 * - **Subscription login only.** Codex signed in with ChatGPT spends the plan's
 *   allowance; signed in with an API key it bills per token. This refuses the
 *   second (see codexLoginMode), strips every API-key variable from the child's
 *   environment, and never passes `apiKey`.
 * - **Confined.** The owner's own Codex config runs with
 *   `sandbox_mode = "danger-full-access"`. Unattended runs override it on every
 *   call: read-only for planning/review stages, workspace-write (this folder
 *   only) for engineers, network off, no web search, never ask for approval.
 *   That is an OS sandbox — stronger than the Claude engine's command
 *   allowlist for keeping writes inside the folder.
 * - **No tools outside the sandbox.** MCP servers run outside Codex's sandbox
 *   (the owner's config has `node_repl`, which executes arbitrary code), so
 *   every configured MCP server is switched off for these runs.
 * - **Its own window.** A usage-limit stop reports `rateLimit: rejected` with
 *   the reset time read out of the message, and the scheduler sleeps Codex
 *   tasks only — Claude's keep going.
 */

/** One turn's input as the SDK takes it: text, plus pictures by path (M59 사진 첨부). */
export type CodexTurnInput = string | Array<{ type: 'text'; text: string } | { type: 'local_image'; path: string }>;

/** Minimal surface of the SDK's Thread this adapter uses — swapped out in tests. */
export interface CodexThreadLike {
  runStreamed(input: CodexTurnInput, options?: { signal?: AbortSignal }): Promise<{ events: AsyncGenerator<CodexEvent> }>;
}

/** The subset of ThreadEvent fields read here. */
export interface CodexEvent {
  type: string;
  item?: { type: string; text?: string; message?: string } & CodexItemLike;
  usage?: {
    input_tokens: number;
    cached_input_tokens: number;
    cache_write_input_tokens?: number;
    output_tokens: number;
  };
  error?: { message: string };
  message?: string;
}

export interface CodexThreadSettings {
  workingDirectory: string;
  sandboxMode: 'read-only' | 'workspace-write';
  /** A permission profile that also closes reading (security/sandbox.ts); used instead of `sandboxMode`. */
  permissions?: string[];
  model?: string;
  modelReasoningEffort: 'low' | 'medium' | 'high';
  disabledMcpServers: string[];
  /** Codex features switched off for unattended runs — see UNATTENDED_DISABLED_FEATURES. */
  disabledFeatures: readonly string[];
  env: Record<string, string>;
}

/**
 * The owner's personal Codex extensions, switched off for every unattended
 * run — the Codex counterpart of the Claude engine's `settingSources: []`.
 *
 * Found on the real machine: `hooks` runs the memory-keeper plugin, whose
 * SessionEnd hook writes a summary and pushes it to the owner's GitHub — once
 * per stage, overnight. `browser_use*` and `computer_use` drive a browser or
 * the desktop from *outside* the sandbox, which would walk straight past the
 * network switch. `plugins`/`apps` bring tools nobody vetted for unattended
 * use, and `memories` carries other sessions into this one.
 */
export const UNATTENDED_DISABLED_FEATURES = [
  'hooks',
  'plugins',
  'remote_plugin',
  'apps',
  'browser_use',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'computer_use',
  'memories',
  'image_generation',
  'skill_mcp_dependency_install',
  'in_app_local_automation',
  'shell_snapshot',
  'multi_agent',
] as const;

type ThreadFactory = (settings: CodexThreadSettings) => Promise<CodexThreadLike>;

const sdkFactory: ThreadFactory = async (s) => {
  // Imported lazily: the server runs fine without Codex installed, and the
  // tests never load the 300MB binary.
  const { Codex } = await import('@openai/codex-sdk');
  const featuresOff: Record<string, boolean> = {};
  for (const name of s.disabledFeatures) featuresOff[name] = false;
  const launcher = codexCliLauncher();
  if (!launcher) throw new Error('Codex 실행 파일이 없어요. 의존성을 설치한 뒤 다시 시도해 주세요.');
  const runtime = createIsolatedCodexLauncher(launcher);
  try {
    const codex = new Codex({
      codexPathOverride: runtime.path,
      env: s.env,
      ...(s.permissions?.length ? { configOverrides: s.permissions } : {}),
      config: {
        model_provider: 'openai',
        forced_login_method: 'chatgpt',
        project_doc_max_bytes: 0,
        features: featuresOff,
        mcp_servers: {},
        skills: { include_instructions: false, bundled: { enabled: false } },
      },
    });
    const thread = codex.startThread({
      workingDirectory: s.workingDirectory,
      // `--sandbox` would override the permission profile; the profile keeps the network off too.
      ...(s.permissions?.length ? {} : { sandboxMode: s.sandboxMode, networkAccessEnabled: false }),
      approvalPolicy: 'never',
      webSearchMode: 'disabled',
      skipGitRepoCheck: true,
      modelReasoningEffort: s.modelReasoningEffort,
      ...(s.model ? { model: s.model } : {}),
    }) as unknown as CodexThreadLike;
    return {
      async runStreamed(input, options) {
        try {
          const { events } = await thread.runStreamed(input, options);
          return {
            events: (async function* () {
              try { yield* events; } finally { runtime.cleanup(); }
            })(),
          };
        } catch (error) { runtime.cleanup(); throw error; }
      },
    };
  } catch (error) { runtime.cleanup(); throw error; }
};

let threadFactory: ThreadFactory = sdkFactory;

/** Test-only: replace how threads are created (null restores the SDK). */
export function setCodexThreadFactoryForTests(f: ThreadFactory | null): void {
  threadFactory = f ?? sdkFactory;
}

/**
 * How Codex is signed in, reported by the official CLI status command.
 * Authentication caches and token values are never opened by this app.
 * 'chatgpt' = plan allowance; 'apikey' = per-token billing, refused here.
 */
export function codexLoginMode(refresh = false): Promise<CodexLogin> {
  return officialCodexLoginStatus(codexChildEnv(), refresh);
}

/** Variables the Codex child must never see: other engines' secrets and anything that would switch it to API billing. */
const STRIPPED_ENV = /^(OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN|OPENAI_BASE_URL|OPENAI_API_BASE|CHATGPT_BASE_URL|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|GITHUB_TOKEN|GH_TOKEN)$/;

function codexEnv(cwd: string): Record<string, string> {
  const env = codexChildEnv();
  return { ...env, ...(engineGitEnv(cwd, env) as Record<string, string>) };
}

export function codexChildEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined && !STRIPPED_ENV.test(k)) env[k] = v;
  }
  return env;
}

/**
 * Seconds until a usage limit lifts, read from Codex's own wording — "try
 * again in 2 days 3 hours 5 minutes" or "try again at 3:45 PM". Null when
 * the message says neither; the scheduler then backs off instead.
 */
export function parseCodexResetSeconds(message: string, now = new Date()): number | null {
  const inMatch = /try again in ([^.]+)/i.exec(message);
  if (inMatch) {
    let total = 0;
    for (const [, n, unit] of inMatch[1].matchAll(/(\d+)\s*(day|hour|hr|minute|min|second|sec)s?/gi)) {
      const k = unit.toLowerCase();
      total += Number(n) * (k.startsWith('d') ? 86_400 : k.startsWith('h') ? 3_600 : k.startsWith('m') ? 60 : 1);
    }
    if (total > 0) return total;
  }
  const atMatch = /try again at (\d{1,2}):(\d{2})\s*(AM|PM)?/i.exec(message);
  if (atMatch) {
    let h = Number(atMatch[1]) % 12;
    if (atMatch[3]?.toUpperCase() === 'PM') h += 12;
    if (!atMatch[3]) h = Number(atMatch[1]);
    const target = new Date(now);
    target.setHours(h, Number(atMatch[2]), 0, 0);
    if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
    return Math.round((target.getTime() - now.getTime()) / 1000);
  }
  return null;
}

const RATE_RE = /usage limit|rate[ _-]?limit|\b429\b|too many requests|quota exceeded|credits?\b/i;
const AUTH_RE = /\b401\b|\b403\b|unauthori[sz]ed|not logged in|log ?in required|please (log|sign) ?in|authentication|refresh token|token (has )?expired/i;

/** A ChatGPT-login Codex stage, mapped onto the same result the Claude engine returns. */
export async function runCodexStage(
  params: RunAgentStageParams & { tier?: 'opus' | 'sonnet' },
): Promise<RunAgentStageResult> {
  const { stage, systemPrompt, promptText, cwd, permissionMode, runId } = params;
  const zero: StageUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const base = {
    usage: zero,
    totalCostUsd: 0,
    rateLimit: null as RateLimitSignal | null,
    authError: false,
    isError: true,
    cancelled: false,
    transientError: false,
    maxTurnsReached: false,
  };

  if (isCancelled(runId)) {
    return { ...base, text: '', report: '', cancelled: true, errorDetail: 'cancelled by owner before this stage started' };
  }

  // The tripwire, like the Claude engine's Fable check: an API-key login
  // bills per token, which is everything this tool exists to avoid.
  const login = await codexLoginMode(true);
  if (login !== 'chatgpt') {
    return {
      ...base,
      text: '',
      report: '',
      authError: true,
      errorDetail:
        login === 'apikey'
          ? 'Codex가 API 키로 로그인돼 있어요 — 토큰마다 과금되므로 쓰지 않아요. 터미널에서 codex login으로 ChatGPT 계정 로그인으로 바꿔 주세요'
          : login === 'unknown'
            ? 'Codex 로그인 상태를 확인하지 못했어요. codex login status를 확인한 뒤 다시 시도해 주세요'
            : 'Codex 로그인이 없어요 — 터미널에서 codex login으로 ChatGPT 계정에 로그인해 주세요',
    };
  }

  const effortEnv = process.env.CODEX_REASONING_EFFORT;
  const thread = await threadFactory({
    workingDirectory: cwd,
    sandboxMode: permissionMode === 'plan' ? 'read-only' : 'workspace-write',
    permissions: codexPermissions(cwd, permissionMode === 'plan'),
    model: process.env.CODEX_MODEL?.trim() || undefined,
    modelReasoningEffort:
      effortEnv === 'low' || effortEnv === 'medium' || effortEnv === 'high'
        ? effortEnv
        : params.tier === 'opus'
          ? 'high'
          : 'medium',
    disabledMcpServers: [],
    disabledFeatures: UNATTENDED_DISABLED_FEATURES,
    // The git Codex runs by itself, outside its own sandbox, goes through ours.
    env: codexEnv(cwd),
  });

  const ac = new AbortController();
  registerSession(runId, async () => ac.abort());
  const timeoutMs = params.timeoutMs ?? stageTimeoutMs();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    console.warn(`[engine:codex] "${stage}" 단계가 ${Math.round(timeoutMs / 60_000)}분 넘게 끝나지 않아 멈춥니다`);
    ac.abort();
  }, timeoutMs);
  timer.unref?.();

  const blocks: string[] = [];
  /** Live activity log (M55 ③): commands and file changes, each recorded once however many events announce it. */
  const activityCtx: ActivityContext = { runId, stage, role: params.role, cwd };
  const seenActivityItems = new Set<string>();
  const noteActivity = (item: NonNullable<CodexEvent['item']>): void => {
    if (!params.role || (item.id && seenActivityItems.has(item.id))) return;
    // Remembered only once something was recorded: a search announced before
    // its query is known must still be picked up when it completes.
    if (recordCodexItem(activityCtx, item) > 0 && item.id) seenActivityItems.add(item.id);
  };
  let finalResponse = '';
  let usage: StageUsage = zero;
  let errorDetail: string | null = null;
  /** Non-fatal notices Codex surfaces as items (e.g. a hook-config warning). */
  const notices: string[] = [];

  const input = [
    '# 너의 역할',
    systemPrompt,
    '',
    '## 실행 환경',
    '- 무인 실행이다. 아무도 질문에 답할 수 없다 — 확인을 구하지 말고 판단해서 진행해라.',
    '- 이 폴더 밖은 건드리지 마라. 네트워크는 꺼져 있다. git push는 하지 마라.',
    '- MCP 서버(ContextOS 포함)는 쓸 수 없다. 그걸 쓰라는 지시가 있어도 무시하고, 파일을 직접 읽어라.',
    '- 사람이 읽는 모든 문장(진행·요약·보고)은 한국어로 쓴다. 코드·식별자는 예외.',
    '',
    '---',
    '',
    promptText,
  ].join('\n');

  // M59: attached pictures go in as files Codex opens itself — the paths are
  // in the server's data folder, read by the CLI when the turn starts.
  const turnInput: CodexTurnInput = params.images?.length
    ? [{ type: 'text', text: input }, ...params.images.map((img) => ({ type: 'local_image' as const, path: img.path }))]
    : input;

  try {
    const { events } = await thread.runStreamed(turnInput, { signal: ac.signal });
    for await (const ev of events) {
      // A command and a search are fully described the moment they start, so
      // they show up live; a file change is only known once it is applied.
      if (ev.type === 'item.started' && ev.item && (ev.item.type === 'command_execution' || ev.item.type === 'web_search')) {
        noteActivity(ev.item);
      } else if (ev.type === 'item.completed' && ev.item) {
        noteActivity(ev.item);
        if (ev.item.type === 'agent_message' && ev.item.text) {
          blocks.push(ev.item.text);
          finalResponse = ev.item.text;
        } else if (ev.item.type === 'error' && ev.item.message) {
          // An error *item* is a notice, not a failure — a real run reported
          // "clamping SessionEnd hook timeout to 3s" this way and still
          // answered. Fatal errors arrive as turn.failed / error events.
          notices.push(ev.item.message);
        }
      } else if (ev.type === 'turn.completed' && ev.usage) {
        const cached = ev.usage.cached_input_tokens ?? 0;
        usage = {
          inputTokens: Math.max(0, ev.usage.input_tokens - cached),
          outputTokens: ev.usage.output_tokens,
          cacheReadTokens: cached,
          cacheWriteTokens: ev.usage.cache_write_input_tokens ?? 0,
        };
      } else if (ev.type === 'turn.failed') {
        errorDetail = ev.error?.message ?? 'Codex 차례가 실패했어요';
      } else if (ev.type === 'error') {
        errorDetail = errorDetail ?? ev.message ?? 'Codex 오류';
      }
    }
  } catch (err) {
    errorDetail = errorDetail ?? (err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
    unregisterSession(runId);
  }

  if (notices.length > 0) console.warn(`[engine:codex] "${stage}" 알림: ${notices.join(' / ').slice(0, 300)}`);
  const cancelled = isCancelled(runId);
  const { text, report } = assembleStageText(blocks, finalResponse);
  if (cancelled) return { ...base, text, report, usage, cancelled: true, errorDetail: 'cancelled by owner' };
  if (timedOut) {
    return {
      ...base,
      text,
      report,
      usage,
      timedOut: true,
      errorDetail: `${Math.round(timeoutMs / 60_000)}분 넘게 끝나지 않아 멈췄어요 — 같은 곳을 맴돌았거나 응답이 끊겼을 수 있어요`,
    };
  }
  if (!errorDetail) {
    return { ...base, text, report, usage, isError: false, rateLimit: { status: 'allowed', resetsAt: null }, errorDetail: null };
  }

  if (RATE_RE.test(errorDetail)) {
    const secs = parseCodexResetSeconds(errorDetail);
    return {
      ...base,
      text,
      report,
      usage,
      rateLimit: { status: 'rejected', resetsAt: secs != null ? Math.floor(Date.now() / 1000) + secs : null },
      errorDetail,
    };
  }
  const authError = AUTH_RE.test(errorDetail);
  return {
    ...base,
    text,
    report,
    usage,
    authError,
    transientError: !authError && isTransientMessage(errorDetail),
    errorDetail,
  };
}

export interface CodexStatus {
  /** The SDK (and its bundled CLI) is installed in this server. */
  installed: boolean;
  login: CodexLogin;
  /** Safe to queue work on: installed and signed in with a plan, not an API key. */
  ready: boolean;
  /** Plain-Korean reason when not ready. */
  reason: string | null;
}

/** Whether Codex can take work right now — the dashboard greys the choice out when not. */
export async function codexStatus(refresh = false): Promise<CodexStatus> {
  // The SDK is ESM-only (its exports have no "require" condition), so a
  // createRequire().resolve() always says "missing" — resolve it as an import.
  let installed = false;
  try {
    installed = codexCliLauncher() != null;
  } catch {
    installed = false;
  }
  const login = await codexLoginMode(refresh);
  const reason = !installed
    ? 'Codex가 설치돼 있지 않아요 (pnpm --filter @aiteam/server add @openai/codex-sdk)'
    : login === 'apikey'
      ? 'Codex가 API 키로 로그인돼 있어요 — 과금되므로 쓰지 않아요. codex login으로 ChatGPT 로그인으로 바꿔 주세요'
      : login === 'none'
        ? 'Codex 로그인이 없어요 — 터미널에서 codex login으로 ChatGPT 계정에 로그인한 뒤 다시 확인해 주세요'
        : login === 'unknown'
          ? 'Codex 로그인 상태를 확인하지 못했어요. 터미널에서 codex login status를 확인한 뒤 다시 눌러 주세요'
          : null;
  return { installed, login, ready: reason == null, reason };
}
