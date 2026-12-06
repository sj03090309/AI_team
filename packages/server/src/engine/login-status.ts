import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export type CodexLogin = 'chatgpt' | 'apikey' | 'none' | 'unknown';
export interface LoginCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  failed?: boolean;
}
type Runner = (command: string, args: string[], env: NodeJS.ProcessEnv) => LoginCommandResult | Promise<LoginCommandResult>;

const officialRunner: Runner = (command, args, env) => new Promise((resolve) => {
  execFile(command, args, { env, encoding: 'utf8', timeout: 3_000, maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout, stderr) => {
    const status = error ? typeof error.code === 'number' ? error.code : null : 0;
    resolve({ status, stdout, stderr, failed: error != null && status == null });
  });
});
let runner: Runner = officialRunner;
const checks = new Map<string, { expires: number; promise: Promise<LoginCommandResult> }>();

function check(key: string, command: string, args: string[], env: NodeJS.ProcessEnv, refresh = false): Promise<LoginCommandResult> {
  const cached = checks.get(key);
  if (!refresh && cached && cached.expires > Date.now()) return cached.promise;
  // Share in-flight requests, and keep a short cache so polling cannot spawn
  // one CLI process per dashboard widget. Explicit refresh skips the cache.
  const promise = Promise.resolve(runner(command, args, env));
  checks.set(key, { expires: Date.now() + 5_000, promise });
  return promise;
}

/** Tests supply only public status output; no auth cache is read or created. */
export function setLoginStatusRunnerForTests(next: Runner | null): void {
  runner = next ?? officialRunner;
  checks.clear();
}

/** The same official CLI dependency used by the installed Codex SDK. */
export function codexCliLauncher(): string | null {
  try {
    const sdkRequire = createRequire(import.meta.resolve('@openai/codex-sdk'));
    const packageJson = sdkRequire.resolve('@openai/codex/package.json');
    const launcher = join(dirname(packageJson), 'bin', 'codex.js');
    return existsSync(launcher) ? launcher : null;
  } catch { return null; }
}

/** Resolve the native Claude Code runtime shipped with the Agent SDK. */
export function claudeCodeExecutable(): string | null {
  try {
    const sdkRequire = createRequire(import.meta.resolve('@anthropic-ai/claude-agent-sdk'));
    const suffix = process.platform === 'win32' ? '.exe' : '';
    const packages = process.platform === 'linux'
      ? [`linux-${process.arch}`, `linux-${process.arch}-musl`]
      : [`${process.platform}-${process.arch}`];
    for (const platform of packages) {
      try {
        const executable = sdkRequire.resolve(`@anthropic-ai/claude-agent-sdk-${platform}/claude${suffix}`);
        if (existsSync(executable)) return executable;
      } catch { /* Try the next supported native package. */ }
    }
    return null;
  } catch { return null; }
}

/** Never expose or log raw CLI output: it may contain account information. */
export function parseCodexLoginStatus(result: LoginCommandResult): CodexLogin {
  if (result.failed || result.status == null) return 'unknown';
  const output = `${result.stdout}\n${result.stderr}`;
  if (result.status === 0 && /logged in using chatgpt/i.test(output)) return 'chatgpt';
  if (result.status === 0 && /logged in using (?:an? )?api key/i.test(output)) return 'apikey';
  if (/not logged in/i.test(output)) return 'none';
  return 'unknown';
}

/** Ask Codex through its supported command instead of opening auth.json. */
export async function officialCodexLoginStatus(env: NodeJS.ProcessEnv, refresh = false): Promise<CodexLogin> {
  const launcher = codexCliLauncher();
  if (!launcher) return 'unknown';
  return parseCodexLoginStatus(await check('codex', process.execPath, [launcher, 'login', 'status'], env, refresh));
}

export interface ClaudeCodeStatus {
  installed: boolean;
  ready: boolean;
  login: 'subscription' | 'apikey' | 'none' | 'unknown';
  reason: string | null;
}

export async function claudeCodeStatus(refresh = false): Promise<ClaudeCodeStatus> {
  const executable = claudeCodeExecutable();
  if (!executable) return { installed: false, ready: false, login: 'none', reason: 'Claude Code 실행 파일이 없어요. 의존성을 설치한 뒤 다시 확인해 주세요.' };
  // Keep an existing supported OAuth environment credential for the official
  // CLI, but never copy it into a response, log, file, or browser bundle.
  const env = { ...process.env };
  for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN']) delete env[key];
  const result = await check('claude', executable, ['auth', 'status', '--json'], env, refresh);
  if (!result.failed && result.status != null) {
    try {
      const status = JSON.parse(result.stdout) as { loggedIn?: boolean; authMethod?: string; apiProvider?: string };
      if (['api_key', 'api_key_helper', 'third_party'].includes(status.authMethod ?? '') || status.apiProvider && status.apiProvider !== 'firstParty') {
        return { installed: true, ready: false, login: 'apikey', reason: 'Claude Code가 API 결제로 연결돼 있어요. claude auth login --claudeai로 구독 계정에 로그인해 주세요.' };
      }
      if (result.status === 0 && status.loggedIn === true && ['claude.ai', 'oauth_token'].includes(status.authMethod ?? '')) {
        return { installed: true, ready: true, login: 'subscription', reason: null };
      }
      if (status.loggedIn === false) return { installed: true, ready: false, login: 'none', reason: 'Claude Code 로그인이 없어요. 터미널에서 claude auth login --claudeai를 실행한 뒤 다시 확인해 주세요.' };
    } catch { /* Unknown output must not enable an unverified billing path. */ }
  }
  return { installed: true, ready: false, login: 'unknown', reason: 'Claude Code 로그인 상태를 확인하지 못했어요. 터미널에서 claude auth status를 확인한 뒤 다시 눌러 주세요.' };
}
