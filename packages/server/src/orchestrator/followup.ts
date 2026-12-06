import type { DiffPayload } from '@aiteam/shared';
import { listArtifactsByRun } from '../db/artifacts.js';
import type { Task } from '@aiteam/shared';

/** Artifact types whose payload carries a git diff. */
const CODE_TYPES = new Set(['diff', 'ui-diff', 'rework', 'test-fix']);
const MAX_FILES_LISTED = 20;
const MAX_SUMMARY_CHARS = 900;

function clip(text: string, max = MAX_SUMMARY_CHARS): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max).trimEnd()}…`;
}

/**
 * Renders what a finished task actually produced, as a preamble for its
 * follow-up.
 *
 * The workspace itself is still the source of truth — agents read the files
 * and git history directly. This block exists so the PM knows, before reading
 * anything, that it is EXTENDING an existing result rather than building from
 * scratch: which files already exist, and what the last review said about
 * them. Without it a follow-up prompt like "달력에 알림 기능도 넣어줘" reads as
 * a brand-new project.
 */
export function buildFollowUpPrompt(parent: Task, newRequest: string): string {
  // Each entry is one block; they are joined with a blank line at the end, so
  // entries must not carry their own trailing blanks (that double-spaced the
  // whole preamble).
  const sections: string[] = [
    [
      '## 이어서 하는 작업입니다',
      '이 워크스페이스에는 이전 작업의 결과물이 이미 있습니다. 처음부터 새로 만들지 말고,',
      '기존 코드를 읽고 그 위에 이어서 작업하세요.',
    ].join('\n'),
    `### 이전 작업 요청\n${clip(parent.prompt, 500)}`,
  ];

  if (parent.runId) {
    const artifacts = listArtifactsByRun(parent.runId);

    const files = new Set<string>();
    for (const a of artifacts) {
      if (!CODE_TYPES.has(a.type)) continue;
      for (const f of (a.payload as DiffPayload)?.filesChanged ?? []) files.add(f);
    }
    if (files.size > 0) {
      const list = [...files].slice(0, MAX_FILES_LISTED);
      const more = files.size > MAX_FILES_LISTED ? `\n… 외 ${files.size - MAX_FILES_LISTED}개` : '';
      sections.push(`### 이전 작업이 만든 파일\n${list.map((f) => `- ${f}`).join('\n')}${more}`);
    }

    // The last review/direction verdict is the most useful single carry-over:
    // it names what was already known to be imperfect.
    const verdict = [...artifacts].reverse().find((a) => a.type === 'review' || a.type === 'direction');
    if (verdict) {
      const summary = (verdict.payload as { summary?: string } | null)?.summary ?? '';
      if (summary.trim()) {
        sections.push(`### 이전 작업의 마지막 검토 의견\n${clip(summary)}`);
      }
    }
  }

  sections.push(`${FOLLOW_UP_REQUEST_HEADING}\n${newRequest.trim()}`);
  return sections.join('\n\n');
}

/** Where a follow-up prompt's new request starts — everything above it is carried-over context. */
export const FOLLOW_UP_REQUEST_HEADING = '## 이번에 추가로 해야 할 일';

/**
 * The owner's own words in a follow-up prompt (M59): what comes after the last
 * FOLLOW_UP_REQUEST_HEADING. Null when the heading is gone (the owner rewrote
 * the whole thing) or nothing follows it.
 */
export function followUpRequestOf(prompt: string): string | null {
  const at = prompt.lastIndexOf(`${FOLLOW_UP_REQUEST_HEADING}\n`);
  if (at < 0) return null;
  return prompt.slice(at + FOLLOW_UP_REQUEST_HEADING.length + 1).trim() || null;
}
