import type { WorkspaceSettingsFields } from '@aiteam/shared';
import { recordActivity } from '../engine/activity.js';
import { maybeCaptureRunScreen } from './capture.js';
import { outputTail, realProcDeps, type ProcDeps } from './owner-commands.js';

/**
 * M56 ⑨ 폴더별 준비 설정: what the owner saved for a folder, put to work —
 * the setup command before a fresh run, the test command and the rules in the
 * stage prompts. (The settings themselves live in db/workspace-settings.ts; the
 * server's own run of the test command is orchestrator/test-gate.ts.)
 */

/** How long the setup command (`pnpm install` in a fresh worktree…) may take. */
export const SETUP_TIMEOUT_MS = 10 * 60_000;

export const RULES_HEADING = '## 이 폴더의 규칙 (오너가 정함)';
export const TEST_HEADING = '## 이 폴더의 테스트 명령';

/** Stages that write or check code — the ones told how this folder is tested. */
const ENGINEER_STAGES = new Set(['backend', 'frontend', 'devops', 'qa']);
const REVIEW_STAGES = new Set(['techlead']);

/**
 * The folder's own section of a stage prompt, or '' when there is nothing to
 * say. Rules go to every stage; the test command only to the stages that
 * build, test or judge code.
 */
export interface FolderPromptOptions {
  /**
   * The saved test command is one the agents' Bash guard refuses (`a && b`,
   * `bun test`, `./scripts/test.sh`…). Telling them to run it would only burn
   * turns on denied calls; the server runs it for them instead (M59).
   */
  testCommandAgentBlocked?: boolean;
}

export function renderFolderSettingsForPrompt(
  settings: Pick<WorkspaceSettingsFields, 'rules' | 'testCommand'>,
  stage: string,
  options: FolderPromptOptions = {},
): string {
  const parts: string[] = [];
  const rules = settings.rules.trim();
  if (rules) parts.push(`${RULES_HEADING}\n${rules}`);
  const test = settings.testCommand.trim();
  if (test && ENGINEER_STAGES.has(stage)) {
    parts.push(
      options.testCommandAgentBlocked
        ? `${TEST_HEADING}\n이 폴더의 테스트 명령: \`${test}\` — 이 명령은 팀원이 직접 돌릴 수 없는 형태예요(한 번에 단순한 명령 하나만 허용). ` +
            '관련 테스트를 허용된 단순한 명령으로 돌려 확인하세요. 작업이 끝나면 서버가 이 명령을 그대로 돌려 확인해요.'
        : `${TEST_HEADING}\n이 폴더의 테스트 명령: \`${test}\` — 끝내기 전에 돌려서 통과시키세요. 작업이 끝나면 서버도 이 명령을 직접 돌려 확인해요.`,
    );
  } else if (test && REVIEW_STAGES.has(stage)) {
    parts.push(
      `${TEST_HEADING}\n이 폴더의 테스트 명령: \`${test}\` — 서버가 직접 돌린 결과가 함께 있으면 그걸 근거로 판단하세요.`,
    );
  }
  return parts.join('\n\n');
}

export function appendFolderSettings(
  promptText: string,
  settings: Pick<WorkspaceSettingsFields, 'rules' | 'testCommand'>,
  stage: string,
  options: FolderPromptOptions = {},
): string {
  const section = renderFolderSettingsForPrompt(settings, stage, options);
  return section ? `${promptText}\n\n${section}` : promptText;
}

export type SetupOutcome = { ok: true; ran: boolean } | { ok: false; reason: string };

/** Runs the folder's setup command in `cwd`. ran=false when there is none. */
export async function runSetupCommand(
  setupCommand: string,
  cwd: string,
  deps: ProcDeps = realProcDeps,
  timeoutMs = SETUP_TIMEOUT_MS,
): Promise<SetupOutcome> {
  const command = setupCommand.trim();
  if (!command) return { ok: true, ran: false };
  const result = await deps.runShell(command, cwd, timeoutMs);
  if (!result.timedOut && !result.error && result.code === 0) return { ok: true, ran: true };
  const tail = outputTail(result.output);
  const why = result.timedOut
    ? `${Math.round(timeoutMs / 60_000)}분 안에 끝나지 않아 멈췄어요`
    : result.error
      ? `시작하지 못했어요 (${result.error})`
      : `실패했어요 (종료 코드 ${result.code ?? '없음'})`;
  return {
    ok: false,
    reason: `준비 명령 \`${command}\`이(가) ${why} — 폴더 설정의 준비 명령을 확인해 주세요.${tail ? ` 마지막 출력: ${tail}` : ''}`,
  };
}

export interface PrepareFreshRunParams {
  runId: string;
  /** Where the run works (the worktree, for an isolated task). */
  cwd: string;
  settings: WorkspaceSettingsFields;
  deps?: ProcDeps;
}

/**
 * The pipeline hook for a FRESH run (never a resume): the setup command, then
 * the "before" screenshot. A failed setup fails the run — every stage after it
 * would be working in a folder that can't build. A failed capture never does.
 */
export async function prepareFreshRun(params: PrepareFreshRunParams): Promise<SetupOutcome> {
  const { runId, cwd, settings } = params;
  const command = settings.setupCommand.trim();
  if (command) {
    recordActivity(
      { runId, stage: 'setup', role: 'devops', cwd },
      { kind: 'run', target: `준비 명령: ${command}`.slice(0, 160) },
    );
    console.log(`[prep] run ${runId.slice(0, 8)}: 준비 명령 실행 — ${command} (${cwd})`);
  }
  const setup = await runSetupCommand(command, cwd, params.deps);
  if (!setup.ok) return setup;
  await maybeCaptureRunScreen({ runId, kind: 'before', cwd, settings, deps: params.deps });
  return setup;
}
