import {
  checkWorkspaceSettings,
  EMPTY_WORKSPACE_SETTINGS,
  FOLDER_HEALTH_KIND_KO,
  FOLDER_HEALTH_STATUS_KO,
  formatTestDuration,
  WORKSPACE_RULES_MAX,
  type FolderHealthCheck,
  type FolderHealthSummary,
  type WorkspaceSettingsFields,
  type WorkspaceSettingsView,
} from '@aiteam/shared';
import { whenLabel } from '../../format';

/*
 * M56 ⑨ 폴더 설정 editor — the parts that are not React, so they can be tested
 * without a browser.
 */

export type FolderSettingsForm = WorkspaceSettingsFields;
export type FolderSettingsErrors = Partial<Record<keyof FolderSettingsForm, string>>;

export const FIELD_ORDER: readonly (keyof FolderSettingsForm)[] = [
  'setupCommand',
  'testCommand',
  'rules',
  'previewCommand',
  'previewUrl',
];

export function formFromView(view: WorkspaceSettingsView | null | undefined): FolderSettingsForm {
  if (!view) return { ...EMPTY_WORKSPACE_SETTINGS };
  const s = view.settings;
  return {
    setupCommand: s.setupCommand,
    testCommand: s.testCommand,
    rules: s.rules,
    previewCommand: s.previewCommand,
    previewUrl: s.previewUrl,
  };
}

/** What the server would store: commands and address trimmed, rules trimmed. */
export function normalizeForm(form: FolderSettingsForm): FolderSettingsForm {
  return {
    setupCommand: form.setupCommand.trim(),
    testCommand: form.testCommand.trim(),
    rules: form.rules.trim(),
    previewCommand: form.previewCommand.trim(),
    previewUrl: form.previewUrl.trim(),
  };
}

export function isFormDirty(form: FolderSettingsForm, saved: FolderSettingsForm): boolean {
  const a = normalizeForm(form);
  const b = normalizeForm(saved);
  return FIELD_ORDER.some((k) => a[k] !== b[k]);
}

/** The same checks the server runs, so the owner hears about a typo before pressing 저장. */
export function formErrors(form: FolderSettingsForm): FolderSettingsErrors {
  return checkWorkspaceSettings(normalizeForm(form));
}

/** "123 / 4000" under the rules box, and whether it is over. */
export function rulesCounter(rules: string): { text: string; over: boolean } {
  return { text: `${rules.length.toLocaleString()} / ${WORKSPACE_RULES_MAX.toLocaleString()}`, over: rules.length > WORKSPACE_RULES_MAX };
}

/** How much of the guide file the server hands each stage (server orchestrator/context.ts REPO_GUIDE_MAX_CHARS). */
export const GUIDE_MAX_CHARS = 4000;

/**
 * The read-only note about the folder's guide files. The engines do not load
 * them by themselves; the server attaches CLAUDE.md — or AGENTS.md when there
 * is no CLAUDE.md — to every stage as reference text, up to 4,000 characters.
 */
export function guidesNote(guides: WorkspaceSettingsView['guides'] | undefined): string {
  if (!guides) return '';
  const have = [guides.claudeMd && 'CLAUDE.md', guides.agentsMd && 'AGENTS.md'].filter(Boolean) as string[];
  if (have.length === 0) {
    return '이 폴더에는 CLAUDE.md · AGENTS.md가 없어요. 위 규칙만 팀에게 전달돼요.';
  }
  const used = guides.claudeMd ? 'CLAUDE.md' : 'AGENTS.md';
  const limit = GUIDE_MAX_CHARS.toLocaleString();
  return (
    `이 폴더에 ${have.join(' · ')}이(가) 있어요. ${used}의 앞부분 ${limit}자를 모든 단계에 참고 자료로 붙여 줘요` +
    (guides.claudeMd && guides.agentsMd ? ' (AGENTS.md는 CLAUDE.md가 없을 때만 써요)' : '') +
    '. 여기 규칙과 겹치지 않게 적으면 돼요.'
  );
}

/**
 * Under the test command, once it is saved: the agents' command guard refuses
 * it (chained commands, a runner or script it does not know), so only the
 * server can run it. '' when there is nothing to say — including while the
 * field has unsaved edits, since the check is the server's and ran on the
 * saved value.
 */
export function testCommandWarning(view: WorkspaceSettingsView | null | undefined, dirty: boolean): string {
  if (!view || dirty || !view.testCommandAgentBlocked) return '';
  return '팀원은 이 명령을 직접 못 돌려요. 대신 작업 끝에 서버가 돌려서 확인해요.';
}

export interface HealthLine {
  text: string;
  tone: 'ok' | 'danger' | 'warn' | 'muted';
  /** Hover text: what ran and how each part ended. */
  title: string;
}

const HEALTH_TONE: Record<FolderHealthSummary['status'], HealthLine['tone']> = {
  passed: 'ok',
  broken: 'danger',
  error: 'warn',
  none: 'muted',
};

function checkWords(c: FolderHealthCheck): string {
  const how =
    c.status === 'passed'
      ? '통과'
      : c.status === 'timeout'
        ? '시간 초과'
        : c.status === 'failed'
          ? `실패 (종료 코드 ${c.exitCode ?? '없음'})`
          : '돌리지 못함';
  return `${FOLDER_HEALTH_KIND_KO[c.kind]} ${c.command} → ${how}, ${formatTestDuration(c.durationMs)}`;
}

/**
 * M59 건강검진: the one small line beside the test command — "마지막 검진: 통과 ·
 * 어제 오전 03:12". The idle-time check runs the folder's tests without any
 * model call; a broken one also lands in the 할 일 제안 page.
 */
export function healthLine(health: FolderHealthSummary | null | undefined, now = new Date()): HealthLine {
  const about = '할 일이 없을 때 서버가 이 폴더의 테스트를 직접 돌려 봐요 (토큰은 안 써요).';
  if (!health) return { text: '마지막 검진: 아직 안 했어요', tone: 'muted', title: about };
  const parts = [`마지막 검진: ${FOLDER_HEALTH_STATUS_KO[health.status]}`, whenLabel(health.checkedAt, now)];
  if (health.note) parts.push(health.note);
  const details = health.checks.map(checkWords);
  return {
    text: parts.join(' · '),
    tone: HEALTH_TONE[health.status],
    title: [about, ...details, health.status === 'broken' ? '깨진 건 할 일 제안에 올려요.' : ''].filter(Boolean).join('\n'),
  };
}

/** The last folder segment, for the dialog title. */
export function folderTitle(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path;
}
