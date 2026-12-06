import {
  checkWorkspaceSettings,
  EMPTY_WORKSPACE_SETTINGS,
  WORKSPACE_RULES_MAX,
  type WorkspaceSettingsFields,
  type WorkspaceSettingsView,
} from '@aiteam/shared';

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

/** The read-only note about the guide files the engines read on their own. */
export function guidesNote(guides: WorkspaceSettingsView['guides'] | undefined): string {
  if (!guides) return '';
  const have = [guides.claudeMd && 'CLAUDE.md', guides.agentsMd && 'AGENTS.md'].filter(Boolean) as string[];
  if (have.length === 0) {
    return '이 폴더에는 CLAUDE.md · AGENTS.md가 없어요. 위 규칙만 팀에게 전달돼요.';
  }
  return `이 폴더에 ${have.join(' · ')}이(가) 있어요. 팀이 따로 읽으니, 여기 규칙과 겹치지 않게 적으면 돼요.`;
}

/** The last folder segment, for the dialog title. */
export function folderTitle(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path;
}
