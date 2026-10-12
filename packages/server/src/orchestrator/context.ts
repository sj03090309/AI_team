import type { ArtifactType, DiffPayload, PlanPayload, ReviewPayload } from '@aiteam/shared';

/**
 * A parent artifact handed to an agent as context. This is the ONLY form of
 * cross-stage context in this pipeline — no prose conversation history is
 * ever accumulated or passed between stages.
 */
export interface ParentArtifactRef {
  type: ArtifactType;
  producedBy: string;
  payload: unknown;
}

export interface BuildAgentInputParams {
  systemPrompt: string;
  task: string;
  parentArtifacts: ParentArtifactRef[];
}

export interface AgentInput {
  systemPrompt: string;
  promptText: string;
}

const SUMMARY_MAX_CHARS = 500;

/**
 * Per-type prompt budget for artifact text. A flat 500-char cap silently
 * chopped the PM's acceptance criteria off the spec — the planner/PM runs in
 * 'plan' mode and cannot write files, so the artifact TEXT is the entire
 * deliverable; truncating it starved every downstream stage (backend built
 * half a spec, QA had no criteria to verify). Read-only stages get room;
 * diff summaries stay tight because the real detail lives in git.
 */
const SUMMARY_CAP_BY_TYPE: Partial<Record<ArtifactType, number>> = {
  plan: 6000,
  design: 6000,
  review: 2000,
  'security-review': 2000,
  'test-result': 2000,
  // An engineer's closing report — what they built and how to check it. Worth
  // more room now that it IS the report: this used to be the first 500 chars
  // of their narration ("먼저 파일을 읽겠습니다…"), which told QA nothing.
  diff: 1500,
  'ui-diff': 1500,
  rework: 1500,
};

export function summaryCapFor(type: ArtifactType): number {
  return SUMMARY_CAP_BY_TYPE[type] ?? SUMMARY_MAX_CHARS;
}

/** Truncates text down to a short summary for prompt inclusion — used both for parent-artifact summaries here and for stage output summaries in pipeline.ts. */
export function truncate(text: string, maxChars: number = SUMMARY_MAX_CHARS): string {
  const trimmed = text.trim();
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars).trimEnd()}…`;
}

/**
 * Reduces a parent artifact's full payload down to a short summary string.
 * Full detail (the actual patch, git history, files) is always available to
 * the agent directly from the workspace on disk — this is intentionally
 * lossy to keep agentic-session prompts small (token-saving, per M6).
 */
function summarizeArtifact(artifact: ParentArtifactRef): string {
  const cap = summaryCapFor(artifact.type);
  switch (artifact.type) {
    case 'diff': {
      const payload = artifact.payload as DiffPayload;
      const files = payload.filesChanged?.length
        ? `\nFiles changed: ${payload.filesChanged.join(', ')}`
        : '';
      return truncate(`${payload.summary ?? ''}${files}`, cap);
    }
    default: {
      const summary = (artifact.payload as { summary?: string } | null)?.summary;
      return truncate(summary ?? JSON.stringify(artifact.payload), cap);
    }
  }
}

/**
 * Assembles a single agentic-session input from ONLY: the agent's system
 * prompt, the task description, and short summaries of the (already
 * selected) parent artifacts. No prior assistant turns or accumulated prose
 * are ever included, and no JSON-output contract is enforced — the agent is
 * expected to read full detail directly from the workspace (git history,
 * files on disk) and to act on it with real tools, not reply with structured
 * text (see engine/claude-agent.ts).
 */
export function buildAgentInput(params: BuildAgentInputParams): AgentInput {
  const { systemPrompt, task, parentArtifacts } = params;

  const sections: string[] = [`## Task\n${task}`];

  for (const artifact of parentArtifacts) {
    sections.push(
      `## Prior stage output: "${artifact.type}" (from "${artifact.producedBy}")\n` +
        `${summarizeArtifact(artifact)}\n\n` +
        '(This is a short summary only — read the relevant files and git history ' +
        'directly from the workspace for full detail.)',
    );
  }

  return { systemPrompt, promptText: sections.join('\n\n') };
}
