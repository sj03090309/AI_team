/**
 * Filenames that almost certainly hold a live credential rather than project
 * code — an agent never needs to read the VALUE of one of these to do its
 * job (knowing a variable name exists is enough), and letting it `cat` one is
 * one prompt-injected file away from that value ending up quoted in an
 * artifact the owner reads, or committed and pushed in a PR.
 *
 * Zero dependencies on purpose: used by both engine/claude-agent.ts (the tool
 * guard, which pulls in the Agent SDK) and orchestrator/workspace-git.ts
 * (deliberately kept SDK-free so git behavior can be tested without it — see
 * that file's own doc comment). A shared, dependency-free module is what lets
 * both call the exact same definition of "looks like a secret" without
 * choosing between duplicating it or breaking that separation.
 *
 * `.env.example`/`.env.sample`/`.env.template`/`.env.defaults` are
 * deliberately NOT treated as secrets: documenting a new config var in the
 * example file is a normal, frequent task, and by convention those hold
 * placeholders, not real values.
 *
 * Honest limit, matching the rest of this codebase's security guards: this
 * only recognizes a file BY NAME. It cannot stop a recursive `grep`/`rg`
 * across a directory that happens to include one of these from surfacing a
 * matched line in its own output — output-level filtering isn't something a
 * permission callback (or a pre-commit path exclusion) can do.
 */
const SECRET_EXACT_BASENAMES = new Set([
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
  '.npmrc', '.pypirc', '.netrc',
]);
const SECRET_EXTENSIONS = new Set(['.pem', '.ppk', '.p12', '.pfx', '.jks', '.keystore']);
const ENV_SAFE_SUFFIXES = new Set(['example', 'sample', 'template', 'defaults']);

export function looksLikeSecretPath(p: string): boolean {
  const norm = p.replace(/\\/g, '/');
  if (/(^|\/)\.aws\/(credentials|config)$/.test(norm)) return true;

  const base = norm.slice(norm.lastIndexOf('/') + 1);
  if (SECRET_EXACT_BASENAMES.has(base)) return true;

  const dot = base.lastIndexOf('.');
  if (dot > 0 && SECRET_EXTENSIONS.has(base.slice(dot).toLowerCase())) return true;

  if (base === '.env') return true;
  if (base.startsWith('.env.')) {
    return !ENV_SAFE_SUFFIXES.has(base.slice('.env.'.length).toLowerCase());
  }
  return false;
}
