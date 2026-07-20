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
    systemPrompt: body,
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
