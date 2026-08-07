import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { modelTierSchema, type ModelTier } from '@aiteam/shared';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Default location of the agent definition markdown files (repo root `.claude/agents/`). */
const DEFAULT_AGENTS_DIR = join(__dirname, '../../../../.claude/agents');

export interface AgentDefinition {
  name: string;
  /** Model tier declared in the agent's frontmatter (`model:`), used as the router's difficulty seed. */
  defaultModel: ModelTier;
  systemPrompt: string;
}

interface Frontmatter {
  [key: string]: string;
}

/**
 * Splits a `.claude/agents/*.md` file into its YAML frontmatter (flat
 * `key: value` lines only — no nested YAML is used by these files) and the
 * markdown body that follows, which is used verbatim as the system prompt.
 */
function parseFrontmatter(raw: string): { frontmatter: Frontmatter; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { frontmatter: {}, body: raw.trim() };
  }
  const [, frontmatterBlock, body] = match;
  const frontmatter: Frontmatter = {};
  for (const line of frontmatterBlock.split(/\r?\n/)) {
    const separatorIndex = line.indexOf(':');
    if (separatorIndex === -1) continue;
    const key = line.slice(0, separatorIndex).trim();
    const value = line.slice(separatorIndex + 1).trim();
    if (key) frontmatter[key] = value;
  }
  return { frontmatter, body: body.trim() };
}

/**
 * The part of every persona that was the same in every persona (M43).
 *
 * The lessons protocol — the line format, the role list, "don't force one",
 * "say it again if the team broke a lesson it already knew" — was copy-pasted
 * into nine files, taking 19–39% of each. Nine copies of one rule is nine
 * places to forget when the rule changes, and they had already drifted: some
 * files carried the "narrow the audience" line, some didn't.
 *
 * Each persona keeps its own heading and its own good/bad example, because
 * those are role-specific and are the part that actually teaches. Only the
 * shared sentences moved here, appended verbatim to every prompt — the model
 * sees exactly what it saw before.
 *
 * Honest about the size of this: ~190 tokens off a ~40,000-token stage
 * prefix, about 0.6% of a run. This is a maintenance fix that happens to save
 * a little, not a token optimisation. The tokens actually go to the agent
 * reading files with its tools, which no prompt edit touches.
 */
const SHARED_PROTOCOL = [
  '진행 상황·설명·요약 등 사람이 읽는 문장은 한국어로 작성하세요 (코드·식별자 제외).',
  '',
  '## 교훈 남기는 규칙 (모든 직원 공통)',
  '아래 형식으로 남겨라. 저장되어 다음 작업 때 해당 직원의 프롬프트에 자동으로 들어간다.',
  '',
  '    - [교훈] <다음에도 적용될 한 줄 교훈>',
  '    - [교훈:역할1,역할2] <특정 직원에게만 해당되는 교훈>',
  '',
  '역할은 pm/designer/backend/frontend/qa/techlead/devops/ceo 중에서 쓴다.',
  '대상을 좁힐 수 있으면 좁혀라 — 관계없는 직원에게 가는 교훈은 토큰만 태운다.',
  '구체적인 사실·재현 조건·해결책이 들어가야 한다. 훈화는 교훈이 아니다.',
  '없으면 쓰지 마라 — 억지 교훈이 쌓이면 진짜 교훈이 묻힌다.',
  '이미 아는 교훈을 또 어겼다면 그것도 다시 남겨라. 반복 횟수가 기록되어 우선순위가 올라간다.',
].join('\n');

function parseAgentFile(filePath: string): AgentDefinition {
  const raw = readFileSync(filePath, 'utf-8');
  const { frontmatter, body } = parseFrontmatter(raw);

  const name = frontmatter.name;
  if (!name) {
    throw new Error(`Agent file ${filePath} is missing required frontmatter field "name"`);
  }

  const modelResult = modelTierSchema.safeParse(frontmatter.model);
  if (!modelResult.success) {
    throw new Error(
      `Agent file ${filePath} has invalid or missing frontmatter "model" (got "${frontmatter.model}"); expected one of opus/sonnet/haiku`,
    );
  }

  return {
    name,
    defaultModel: modelResult.data,
    systemPrompt: `${body}\n\n${SHARED_PROTOCOL}`,
  };
}

/**
 * Loads every agent definition from `.claude/agents/*.md`, parsing YAML
 * frontmatter (name, model) and treating the markdown body as the system
 * prompt. Defaults to the repo-root `.claude/agents` directory.
 */
export function loadAgentDefinitions(agentsDir: string = DEFAULT_AGENTS_DIR): AgentDefinition[] {
  const files = readdirSync(agentsDir).filter((f) => f.endsWith('.md'));
  return files.map((file) => parseAgentFile(join(agentsDir, file)));
}

/** Loads a single agent definition by name (e.g. "planner", "coder", "reviewer"). */
export function loadAgentDefinition(
  name: string,
  agentsDir: string = DEFAULT_AGENTS_DIR,
): AgentDefinition | undefined {
  return loadAgentDefinitions(agentsDir).find((agent) => agent.name === name);
}
