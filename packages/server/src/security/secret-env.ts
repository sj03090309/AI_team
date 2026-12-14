/**
 * The server's own logins, keys and live database. Nothing that runs files from
 * a project folder gets them — setup, preview and test commands, or a git hook:
 * agents write those files.
 */
const SERVER_ONLY = new Set([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'CODEX_ACCESS_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'DB_PATH',
]);

export function withoutServerSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !SERVER_ONLY.has(key)));
}
