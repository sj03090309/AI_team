/**
 * What a request points at in the code (M59): file paths, line numbers and
 * `function()` names.
 *
 * Two jobs, both learned from real runs:
 *
 * - A request that names the exact place ("session-end.js 228행 …") is a job
 *   for one engineer, however many words it takes to describe. Sizing it by
 *   length gave a 143-character pinpoint fix a planner and a reviewer, and the
 *   engineer ended up with 12% of the tokens.
 * - The words inside a name are not the request. The same fix pulled in a
 *   security review because the FILE was called session-end.js; a folder named
 *   migrations/ would likewise make a one-line fix "architecture work". Every
 *   keyword check therefore reads `stripCodeRefs(text)`, the request with the
 *   names taken out.
 */

/** Extensions a reference to a source/config file ends in. Deliberately closed: "example.com" or "1.5" are not files. */
const FILE_EXT =
  'tsx?|jsx?|mjs|cjs|json|md|mdx|css|scss|sass|less|html?|vue|svelte|astro|py|go|rs|rb|java|kts?|swift|sql|sh|ya?ml|toml|php|cs|c|h|cpp|hpp|txt|lock|xml|gradle|dart|lua|ini|conf|cfg|env|example';

/** A path or bare file name, optionally with `:line` (`src/a.ts:12`, `session-end.js`, `./x.py`). */
const FILE_REF = new RegExp(
  String.raw`(?<![\w./@~-])((?:~|\.{1,2})?\/?(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.(?:${FILE_EXT}))(?::(\d+)(?::\d+)?)?(?![\w/-])`,
  'gi',
);

/**
 * Library names that look like files ("Node.js로 서버 만들어줘"). They name a
 * technology, not a place in this project.
 */
const TECH_NAME =
  /^(?:node|next|nuxt|vue|react|angular|express|three|d3|chart|ember|backbone|nest|solid|alpine|moment|day|p5|anime|pixi|babylon|socket|deno|bun|electron|preact|svelte|ext|knockout|handlebars|mustache|underscore|lodash)\.js$/i;

/** "228행", "228번째 줄", "228번 줄", "line 228", "lines 228-245", "ln 228". */
const LINE_REF = /\d+\s*(?:행|번째\s*(?:줄|라인)|번\s*줄)|\b(?:lines?|ln)\.?\s*\d+/i;
/** "L228" — upper case only, so a word starting with l never counts. */
const LINE_REF_L = /\bL\d+\b/;
/** `foo()`, `store.load()` — a named function the owner wants touched. */
const FUNC_REF = /(?<![\w$.])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\(\)/g;
const INLINE_CODE = /`[^`\n]+`/g;

export interface CodeRefs {
  /** Distinct file references, in first-seen order, without any `:line`. */
  files: string[];
  /** Whether a line number is named anywhere. */
  lines: boolean;
  functions: string[];
}

export function findCodeRefs(text: string): CodeRefs {
  const files: string[] = [];
  let lines = LINE_REF.test(text) || LINE_REF_L.test(text);
  for (const m of text.matchAll(FILE_REF)) {
    const file = m[1];
    if (TECH_NAME.test(file)) continue;
    if (!files.includes(file)) files.push(file);
    if (m[2]) lines = true;
  }
  const functions = [...new Set([...text.matchAll(FUNC_REF)].map((m) => m[1]))];
  return { files, lines, functions };
}

/**
 * The request with every name taken out — inline code, file paths, `fn()` —
 * so keyword checks see what the owner asked for, not what things are called.
 */
export function stripCodeRefs(text: string): string {
  return text
    .replace(INLINE_CODE, ' ')
    .replace(FILE_REF, (whole, file: string) => (TECH_NAME.test(file) ? whole : ' '))
    .replace(FUNC_REF, ' ');
}

/** More files than this and the job is spread out, not pinpointed. */
const MAX_PINPOINT_FILES = 3;

/**
 * True when the request points at an exact place: a line number, a file, or a
 * named function — and no more than a few files of them.
 */
export function isPinpointRequest(text: string): boolean {
  const refs = findCodeRefs(text);
  if (refs.files.length > MAX_PINPOINT_FILES) return false;
  return refs.lines || refs.files.length > 0 || refs.functions.length > 0;
}

/* ------------------------- which layer a file is ------------------------- */

const UI_EXT = /\.(?:tsx|jsx|vue|svelte|astro|css|scss|sass|less|html?)$/i;
const UI_DIR = /(?:^|\/)(?:components?|pages|views|screens|frontend|client|web|ui|styles)\//i;
/** Files that say nothing about the layer (docs, config, data). */
const NEUTRAL_EXT = /\.(?:md|mdx|json|ya?ml|toml|txt|lock|xml|ini|conf|cfg|env|example)$/i;

/**
 * Which side of the app the named files are on — null when none of them say.
 * A `.tsx` file or anything under components/ is screen work; other source
 * files are server/logic work.
 */
export function layersOfFiles(files: readonly string[]): { ui: boolean; backend: boolean } | null {
  let ui = false;
  let backend = false;
  for (const f of files) {
    if (UI_EXT.test(f) || UI_DIR.test(f)) ui = true;
    else if (!NEUTRAL_EXT.test(f)) backend = true;
  }
  return ui || backend ? { ui, backend } : null;
}
