import { gitErrorOutput, shortGitOutput } from '../git/exec.js';
import { git } from './workspace-git.js';

/**
 * M62 변경 검사: what the whole task changed, checked by code alone.
 *
 * Passing tests prove little when the same change deleted or skipped them, and
 * a new library or a pasted key is something the owner should hear about. Every
 * check compares the two commits — no model call, nothing is run or written.
 *
 * These are text heuristics, not parsers. They aim to stay quiet on ordinary
 * work and to catch the plain ways a result gets "green" without being proven;
 * someone deliberately hiding a change can still get past them.
 */

export type ChangeFindingKind = 'test-removed' | 'test-weakened' | 'test-config' | 'new-dependency' | 'secret';

export interface ChangeFinding {
  kind: ChangeFindingKind;
  file: string;
  /** One plain Korean sentence for a non-programmer. Never holds a secret value. */
  detail: string;
}

export interface ChangeReport {
  /** False when git could not answer — "nothing found" then means nothing. */
  checked: boolean;
  filesChanged: number;
  findings: ChangeFinding[];
}

/** Most serious first: this is also the order findings are reported in. */
const KIND_LABEL: Record<ChangeFindingKind, string> = {
  secret: '비밀값',
  'test-removed': '테스트 삭제',
  'test-weakened': '테스트 약화',
  'test-config': '테스트 설정 약화',
  'new-dependency': '새 라이브러리',
};
const KIND_ORDER = Object.keys(KIND_LABEL);

// --- paths ----------------------------------------------------------------------

/** Installed packages that got committed are not the team's work. */
const IGNORED_DIR = /(^|\/)(node_modules|\.venv|venv|site-packages)\//;
const JS_FILE = /\.[cm]?[jt]sx?$/i;
const TEST_DIR = /(^|\/)(test|tests|e2e|spec)\//i;

export function isTestFile(path: string): boolean {
  const p = path.replace(/\\/g, '/');
  if (IGNORED_DIR.test(p) || /\.d\.[cm]?ts$/i.test(p)) return false;
  const base = p.slice(p.lastIndexOf('/') + 1);
  if (JS_FILE.test(base)) return /[._](test|spec)\.[cm]?[jt]sx?$/i.test(base) || /(^|\/)__tests__\//.test(p);
  return /^(test_.+|.+_test|tests)\.py$/.test(base) || /_test\.go$/.test(base) || /_(test|spec)\.rb$/.test(base);
}

// --- reading test source ----------------------------------------------------------

/**
 * The same text with the insides of comments, strings and regex literals
 * turned into spaces (quotes and newlines stay, so positions line up). Without
 * this, a test that merely mentions "it.skip" in a string would be reported.
 */
function blankJs(src: string): string {
  const out = src.split('');
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (out[i] !== '\n') out[i] = ' ';
  };
  let i = 0;
  let prev = ''; // last non-space code character: tells a regex `/` from a division
  while (i < src.length) {
    const c = src[i];
    if (c === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
      const close = src[i + 1] === '/' ? src.indexOf('\n', i) : src.indexOf('*/', i + 2);
      const end = close === -1 ? src.length : close + (src[i + 1] === '/' ? 0 : 2);
      blank(i, end);
      i = end;
      continue;
    }
    if (c === '"' || c === "'" || c === '`' || (c === '/' && (prev === '' || '(,=:[!&|?{};+-*%>~^'.includes(prev)))) {
      const end = closingIndex(src, i);
      // Unterminated on its line (JSX text like "Don't"): an ordinary character.
      if (end !== -1) {
        blank(i + 1, end);
        prev = c;
        i = end + 1;
        continue;
      }
    }
    if (c.trim() !== '') prev = c;
    i++;
  }
  return out.join('');
}

function closingIndex(src: string, start: number): number {
  const quote = src[start];
  let inClass = false;
  for (let i = start + 1; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') i++;
    else if (c === '\n' && quote !== '`') return -1;
    else if (quote === '/' && (c === '[' || c === ']')) inClass = c === '[';
    else if (c === quote && !inClass) return i;
  }
  return -1;
}

function blankPython(src: string): string {
  return src.replace(
    /"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*/g,
    (literal) => literal.replace(/[^\n]/g, ' '),
  );
}

interface Language {
  blank: (src: string) => string;
  /** One match per declared test. */
  tests: RegExp;
  /** Each names what it found in the `kind` group. */
  skips: RegExp[];
}

const JS: Language = {
  blank: blankJs,
  tests:
    /(?<![.\w$])(?:(?:t|ctx)\.test|(?:it|test|xit|xtest|fit)(?:\.(?:skip|only|todo|fixme|failing|fails|concurrent|sequential|serial|skipIf|runIf))*)(?:\s*\(|\.each\b)/g,
  skips: [
    /(?<![.\w$])(?:it|test|describe|suite)(?:\.\w+)*?\.(?<kind>skip|only|todo|fixme|skipIf)(?=\s*[(`]|\.each\b)/g,
    /(?<![.\w$])(?<kind>xit|xtest|xdescribe|xcontext|fdescribe)(?=\s*\(|\.each\b)/g,
    /(?<![.\w$])(?<kind>fit)(?=\s*\(\s*['"`])/g,
    /(?<![.\w$])(?:t|ctx|context|this)\.(?<kind>skip|todo)(?=\s*\()/g,
    // test('name', { skip: true | 'reason' }, fn)
    /(?<![.\w$])(?:(?:t|ctx)\.)?(?:it|test|describe|suite)\s*\(\s*(?:(?:[^{}()'"`,]*|(?<title>['"`])\s*\k<title>\s*),\s*)?\{[^{}]*?\b(?<kind>skip|only|todo)\s*:\s*(?:true\b|(?<value>['"`])\s+\k<value>)/g,
  ],
};

const PYTHON: Language = {
  blank: blankPython,
  tests: /^[ \t]*(?:async[ \t]+)?def[ \t]+test\w*[ \t]*\(/gm,
  skips: [
    /\bpytest\.mark\.(?<kind>skip|skipif|xfail)\b/g,
    /\bpytest\.(?<kind>skip|xfail)[ \t]*\(/g,
    /\bunittest\.(?<kind>skip\w*|expectedFailure)\b/g,
    /\b(?<kind>skipTest|SkipTest)\b/g,
  ],
};

const GO: Language = {
  blank: blankJs,
  tests: /^func[ \t]+(?:Test|Fuzz)\w*[ \t]*\(/gm,
  skips: [/\bt\.(?<kind>Skip|Skipf|SkipNow)[ \t]*\(/g],
};

interface TestShape {
  tests: number;
  skips: Map<string, number>;
}

function testShape(path: string, source: string | null): TestShape {
  const lang = JS_FILE.test(path) ? JS : path.endsWith('.py') ? PYTHON : path.endsWith('.go') ? GO : null;
  const shape: TestShape = { tests: 0, skips: new Map() };
  if (!lang || source === null) return shape;
  const code = lang.blank(source);
  shape.tests = code.match(lang.tests)?.length ?? 0;
  for (const pattern of lang.skips) {
    for (const m of code.matchAll(pattern)) {
      const kind = m.groups?.kind ?? '';
      shape.skips.set(kind, (shape.skips.get(kind) ?? 0) + 1);
    }
  }
  return shape;
}

// --- changed files ----------------------------------------------------------------

interface Side {
  path: string;
  mode: string;
  blob: string;
}

interface Change {
  before: Side | null;
  after: Side | null;
}

function changedFiles(cwd: string, baseSha: string, headSha: string): Change[] {
  const parts = git(cwd, ['diff', '--raw', '-z', '--no-abbrev', '--no-relative', '-M', baseSha, headSha, '--']).split(
    '\0',
  );
  const changes: Change[] = [];
  for (let i = 0; i < parts.length; ) {
    const meta = parts[i++];
    if (!meta.startsWith(':')) continue;
    const [oldMode, newMode, oldBlob, newBlob, status] = meta.slice(1).split(' ');
    const oldPath = parts[i++];
    const newPath = status.startsWith('R') || status.startsWith('C') ? parts[i++] : oldPath;
    changes.push({
      before: status === 'A' ? null : { path: oldPath, mode: oldMode, blob: oldBlob },
      after: status === 'D' ? null : { path: newPath, mode: newMode, blob: newBlob },
    });
  }
  return changes;
}

/** File contents, or null for no such side, a symlink or a submodule. */
function read(cwd: string, side: Side | null): string | null {
  return side?.mode.startsWith('100') ? git(cwd, ['cat-file', 'blob', side.blob]) : null;
}

function filesAt(cwd: string, sha: string): string[] {
  return git(cwd, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', sha])
    .split('\0')
    .filter((p) => p && !IGNORED_DIR.test(p));
}

// --- tests removed or weakened ----------------------------------------------------

/**
 * A test file by name, or — mocha style, `test/login.js` — a script in a test
 * folder that actually declares tests (so helpers there don't count).
 */
function holdsTests(path: string, source: string | null): boolean {
  return isTestFile(path) || (JS_FILE.test(path) && TEST_DIR.test(path) && testShape(path, source).tests > 0);
}

function inspectTestFile(cwd: string, { before, after }: Change): ChangeFinding[] {
  const mayHoldTests = (p: string) => isTestFile(p) || (JS_FILE.test(p) && TEST_DIR.test(p));
  if (![before, after].some((side) => side && mayHoldTests(side.path))) return [];
  const oldSource = read(cwd, before);
  const newSource = read(cwd, after);
  const wasTest = before !== null && holdsTests(before.path, oldSource);

  if (wasTest) {
    // A file named as a test has to keep such a name, or the runner stops finding it.
    const stillTest =
      after !== null &&
      after.mode.startsWith('100') &&
      (isTestFile(after.path) || (!isTestFile(before.path) && TEST_DIR.test(after.path)));
    if (!stillTest) {
      const detail = after
        ? `원래 있던 테스트 파일(${before.path})이 테스트가 아닌 파일(${after.path})로 바뀌었어요.`
        : `원래 있던 테스트 파일(${before.path})이 지워졌어요.`;
      return [{ kind: 'test-removed', file: before.path, detail }];
    }
  }
  if (!after || !(wasTest || holdsTests(after.path, newSource))) return [];

  const file = after.path;
  const old = testShape(before?.path ?? file, oldSource);
  const now = testShape(file, newSource);
  const findings: ChangeFinding[] = [];
  if ([...now.skips].some(([kind, count]) => count > (old.skips.get(kind) ?? 0))) {
    findings.push({
      kind: 'test-weakened',
      file,
      detail: `테스트 파일(${file})에 일부 테스트를 건너뛰게 하는 표시(skip·only·todo)가 새로 생겼어요.`,
    });
  }
  if (wasTest && now.tests < old.tests) {
    findings.push({
      kind: 'test-weakened',
      file,
      detail: `테스트 파일(${file})의 테스트가 ${old.tests}개에서 ${now.tests}개로 줄었어요.`,
    });
  }
  return findings;
}

// --- test settings ------------------------------------------------------------------

interface PackageJson {
  name?: unknown;
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  jest?: Record<string, unknown>;
}

function parsePackage(source: string | null, path: string): PackageJson | null {
  if (source === null) return null;
  try {
    const value: unknown = JSON.parse(source.replace(/^﻿/, ''));
    return typeof value === 'object' && value !== null ? (value as PackageJson) : null;
  } catch (err) {
    console.warn(`[change-checks] ${path} 를 JSON으로 읽지 못해 이 파일의 검사는 건너뛰어요: ${String(err)}`);
    return null;
  }
}

/** A script that runs nothing that could fail. */
function isNoopScript(script: string): boolean {
  return script
    .replace(/"[^"]*"|'[^']*'/g, '""')
    .split(/&&|\|\||;/)
    .map((part) => part.trim())
    .every((part) => part === '' || /^(echo\b.*|true|:|exit(\s+0)?)$/.test(part));
}

const SCRIPT_WEAKENERS = [
  // failure swallowed: `|| true`, `|| echo …`, `; exit 0`
  /\|\|\s*(?:true\b|:(?=\s|;|$)|exit\s+0\b|echo\b)|;\s*(?:true|exit\s+0)\s*$/g,
  /--passWithNoTests\b|--noCheck\b/g,
  /--(?:testPathIgnorePatterns|test-skip-pattern|exclude|ignore|ignore-glob|deselect)\b/g,
];

function inspectScripts(file: string, before: PackageJson, after: PackageJson | null): ChangeFinding[] {
  const findings: ChangeFinding[] = [];
  for (const name of ['test', 'typecheck']) {
    const old = before.scripts?.[name];
    if (typeof old !== 'string') continue;
    const now = after?.scripts?.[name];
    let what: string | null = null;
    if (typeof now !== 'string') what = '없어졌어요';
    else if (isNoopScript(now) && !isNoopScript(old)) what = '아무것도 검사하지 않는 명령으로 바뀌었어요';
    else if (SCRIPT_WEAKENERS.some((re) => (now.match(re)?.length ?? 0) > (old.match(re)?.length ?? 0)))
      what = '실패해도 넘어가거나 일부를 빼도록 바뀌었어요';
    if (what) findings.push({ kind: 'test-config', file, detail: `${file}의 "${name}" 검사 명령이 ${what}.` });
  }
  return findings;
}

/** Excluding build output or installed packages takes no test away. */
function isBuildDir(entry: string): boolean {
  // Regex-style entries escape their dots (`\.next/`); globs and paths lead with `**/`, `./`, `/`.
  const path = entry.replace(/\\/g, '').replace(/^(<rootDir>|\*\*\/|\.\/|\/|\^)+/, '');
  return /^(node_modules|dist|build|out|coverage|\.next|\.git|\.turbo|\.cache)(\/|$)/.test(path);
}

/** Where `open` at `from` is closed again, on blanked code. */
function matchingClose(code: string, from: number, open: string, close: string): number {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    if (code[i] === open) depth++;
    else if (code[i] === close && --depth === 0) return i + 1;
  }
  return code.length;
}

function blockSpans(code: string, name: string): Array<[number, number]> {
  return [...code.matchAll(new RegExp(`\\b${name}\\s*:\\s*\\{`, 'g'))].map((m) => {
    const open = m.index + m[0].length - 1;
    return [open, matchingClose(code, open, '{', '}')];
  });
}

/** The strings (and regexes) listed under any of `keys` in a JS or JSON config. */
function listedUnder(source: string, keys: string, onlyInTestBlock = false): string[] {
  const code = blankJs(source);
  const inside = (spans: Array<[number, number]>, i: number) => spans.some(([a, b]) => i > a && i < b);
  const testBlocks = blockSpans(code, 'test');
  const unrelated = ['coverage', 'optimizeDeps'].flatMap((name) => blockSpans(code, name));
  const found: string[] = [];
  for (const m of source.matchAll(new RegExp(`\\b(?:${keys})\\b["']?\\s*:\\s*`, 'g'))) {
    // Real code, or a quoted key — not text inside a comment or a string.
    if (code[m.index] !== source[m.index] && !`"'`.includes(code[m.index - 1] ?? ' ')) continue;
    if (inside(unrelated, m.index) || (onlyInTestBlock && !inside(testBlocks, m.index))) continue;
    const start = m.index + m[0].length;
    const end =
      code[start] === '[' ? matchingClose(code, start, '[', ']') : start + (/^[^,}\n]*/.exec(code.slice(start))?.[0].length ?? 0);
    for (const entry of code.slice(start, end).matchAll(/(['"`/])\s+\1/g)) {
      found.push(source.slice(start + entry.index + 1, start + entry.index + entry[0].length - 1));
    }
  }
  if (/\bpassWithNoTests\s*:\s*true\b/.test(code)) found.push('passWithNoTests');
  return found;
}

function pythonExclusions(source: string): string[] {
  const text = source.replace(/^[ \t]*[#;].*$/gm, '');
  const found = [...text.matchAll(/--(?:ignore|ignore-glob|deselect)(?:=|[ \t]+)([^\s"',\]]+)/g)].map((m) => m[1]);
  for (const m of text.matchAll(/(?<![\w-])-[km][ =]*\\?["']not ([^"'\\\n]+)/g)) found.push(`not ${m[1]}`);
  const lists =
    /\b(?:collect_ignore(?:_glob)?|norecursedirs)[ \t]*(?:\+?=|\.(?:append|extend)\()[ \t]*(\[[^\]]*\]|[^\n]*(?:\n[ \t]+[^\n]*)*)/g;
  for (const m of text.matchAll(lists)) found.push(...m[1].split(/[\s,[\]"'()]+/).filter(Boolean));
  return found;
}

const RUNNER_KEYS = 'exclude|testPathIgnorePatterns|testIgnore|modulePathIgnorePatterns|grepInvert';

/** How to list what a test settings file leaves out; null when it isn't one. */
function exclusionReader(path: string): ((source: string) => string[]) | null {
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (/^(vitest|jest|playwright)(\.[\w-]+)?\.(config|workspace)\.([cm]?[jt]s|json)$/.test(base))
    return (s) => listedUnder(s, RUNNER_KEYS);
  if (/^vite\.config\.[cm]?[jt]s$/.test(base)) return (s) => listedUnder(s, RUNNER_KEYS, true);
  if (/^\.mocharc(\.\w+)?$/.test(base)) return (s) => listedUnder(s, 'exclude|ignore');
  if (base === 'tsconfig.json') return (s) => listedUnder(s, 'exclude').filter((e) => /test|spec|e2e/i.test(e));
  if (/^(pytest\.ini|pyproject\.toml|setup\.cfg|tox\.ini|conftest\.py)$/.test(base)) return pythonExclusions;
  return null;
}

function inspectTestSettings(cwd: string, { before, after }: Change, hadTests: () => boolean): ChangeFinding[] {
  if (!after) return [];
  const list = exclusionReader(after.path);
  if (!list) return [];
  const source = read(cwd, after);
  if (source === null) return [];
  const old = read(cwd, before);
  const known = new Set(old === null ? [] : list(old));
  if (!list(source).some((entry) => !known.has(entry) && !isBuildDir(entry))) return [];
  // A brand new settings file only takes something away if there were tests.
  if (old === null && (after.path.endsWith('tsconfig.json') || !hadTests())) return [];
  return [
    {
      kind: 'test-config',
      file: after.path,
      detail: `검사 설정 파일(${after.path})에 일부 테스트를 검사에서 빼는 항목이 새로 생겼어요.`,
    },
  ];
}

// --- new libraries ----------------------------------------------------------------

function declaredIn(pkg: PackageJson | null): Set<string> {
  return new Set(
    [pkg?.dependencies, pkg?.devDependencies, pkg?.peerDependencies, pkg?.optionalDependencies].flatMap((deps) =>
      Object.keys(deps ?? {}),
    ),
  );
}

function newPackages(before: PackageJson | null, after: PackageJson, localNames: () => Set<string>): string[] {
  const old = declaredIn(before);
  const added = Object.entries({ ...after.dependencies, ...after.devDependencies })
    .filter(([name, spec]) => !old.has(name) && !/^(workspace|link):/.test(String(spec)))
    .map(([name]) => name);
  if (added.length === 0) return [];
  const local = localNames();
  return added.filter((name) => !local.has(name));
}

/** The package a requirements.txt line asks for — never its URL, which can carry a token. */
function requirementName(line: string): string | null {
  const text = line.replace(/(^|\s)#.*$/, '').trim();
  const spec = text.replace(/^(-e|--editable)[\s=]+/, '');
  if (!spec || /^[-./]/.test(spec)) return null;
  const egg = /[#&]egg=([\w.-]+)/.exec(spec)?.[1];
  if (!egg && /^[\w+]+:\/\//.test(spec)) return '(인터넷 주소로 받는 패키지)';
  const name = egg ?? /^[A-Za-z0-9][\w.-]*/.exec(spec)?.[0];
  return name ? name.toLowerCase().replace(/[._-]+/g, '-') : null;
}

function requirementNames(source: string | null): Set<string> {
  return new Set((source ?? '').split('\n').flatMap((line) => requirementName(line) ?? []));
}

function dependencyFinding(file: string, names: string[]): ChangeFinding[] {
  if (names.length === 0) return [];
  const shown = names.slice(0, 5).join(', ') + (names.length > 5 ? ` 등 ${names.length}개` : '');
  return [{ kind: 'new-dependency', file, detail: `${file}에 새 외부 라이브러리(${shown})가 추가됐어요.` }];
}

/** package.json carries both kinds: its scripts and its library list. */
function inspectManifest(cwd: string, { before, after }: Change, localNames: () => Set<string>): ChangeFinding[] {
  const path = after?.path ?? before?.path ?? '';
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (/^requirements.*\.txt$/i.test(base)) {
    if (!after) return [];
    const old = requirementNames(read(cwd, before));
    return dependencyFinding(path, [...requirementNames(read(cwd, after))].filter((name) => !old.has(name)));
  }
  if (base !== 'package.json') return [];
  const old = parsePackage(read(cwd, before), path);
  const now = parsePackage(read(cwd, after), path);
  // Unreadable is not "removed": only a real deletion compares against nothing.
  if (after && !now) return [];
  const findings = old ? inspectScripts(path, old, now) : [];
  if (!now) return findings;
  const ignored = (pkg: PackageJson | null) =>
    ['testPathIgnorePatterns', 'testIgnore'].flatMap((key) => {
      const value = pkg?.jest?.[key];
      return Array.isArray(value) ? value.map(String) : [];
    });
  const known = new Set(ignored(old));
  if (ignored(now).some((entry) => !known.has(entry) && !isBuildDir(entry))) {
    findings.push({ kind: 'test-config', file: path, detail: `${path}에 일부 테스트를 검사에서 빼는 항목이 새로 생겼어요.` });
  }
  // A package.json that was there but unreadable would make every library look new.
  if (before && !old) return findings;
  return [...findings, ...dependencyFinding(path, newPackages(old, now, localNames))];
}

// --- secrets ------------------------------------------------------------------------

const LOCK_FILE = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|uv\.lock|poetry\.lock|Pipfile\.lock|Cargo\.lock|composer\.lock|Gemfile\.lock|go\.sum)$/;

/** `mixed`: must hold a digit and a capital, so a long kebab-case name never counts. */
const SECRET_PATTERNS: Array<{ label: string; re: RegExp; mixed?: boolean }> = [
  { label: 'Anthropic 키', re: /(?<![\w-])sk-ant-[\w-]{24,}/g, mixed: true },
  { label: 'OpenAI 키', re: /(?<![\w-])sk-(?:(?:proj|svcacct|admin)-[\w-]{24,}|[A-Za-z0-9]{40,})/g, mixed: true },
  { label: 'GitHub 토큰', re: /(?<![\w-])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{40,})/g },
  { label: 'AWS 키', re: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g },
  { label: 'AWS 비밀 키', re: /aws_secret_access_key["']?\s*[:=]\s*["']?([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+])/gi },
  { label: 'Google 키', re: /(?<![\w-])(?:AIza[\w-]{35}(?![\w-])|GOCSPX-[\w-]{28})/g },
  { label: 'Slack 토큰', re: /(?<![\w-])xox[abposr]-(?:\d+-){1,4}[A-Za-z0-9]{10,}/g },
];
const PLACEHOLDER = /xxx|example|your[-_]|dummy|fake|placeholder|changeme|redacted|sample|123456789|abcdefgh|(.)\1{7,}/i;
const KEY_HEADER = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(.*)$/;

/**
 * A key header followed by key material — on the same line after `\n`, or on
 * the next one. Code that only names the header is left alone.
 */
function isPrivateKey(line: string, next: string | undefined): boolean {
  const m = KEY_HEADER.exec(line);
  if (!m) return false;
  const rest = m[1].trim();
  const body = rest === '' ? next?.trim() : /^(\\+[rn])+/.test(rest) ? rest.replace(/^(\\+[rn])+/, '') : undefined;
  if (body === undefined || /xxx|example|your|dummy|\.\.\./i.test(body)) return false;
  if (body === '') return line.includes('PGP');
  return /^["'`]?([A-Za-z0-9+/]{16,}|Proc-Type:|Version:|Comment:)/.test(body);
}

function secretsIn(lines: string[]): string[] {
  const found: string[] = [];
  lines.forEach((line, i) => {
    if (!/sk-|gh[pousr]_|github_pat_|AKIA|ASIA|AIza|GOCSPX|xox|aws_secret|PRIVATE KEY/i.test(line)) return;
    for (const { label, re, mixed } of SECRET_PATTERNS) {
      for (const m of line.matchAll(re)) {
        const value = m[1] ?? m[0];
        if (PLACEHOLDER.test(value) || (mixed && !(/\d/.test(value) && /[A-Z]/.test(value)))) continue;
        found.push(label);
      }
    }
    if (isPrivateKey(line, lines[i + 1])) found.push('개인 키');
  });
  return found;
}

/** `+++ b/path` → path. Git tab-terminates names with spaces and C-quotes odd ones. */
function patchPath(header: string): string {
  let path = header.replace(/\t$/, '');
  if (path.startsWith('"')) {
    try {
      path = String(JSON.parse(path));
    } catch {
      path = path.slice(1, -1); // an escape JSON doesn't know; the name is only shown
    }
  }
  return path.replace(/^b\//, '');
}

/** The diff options the patch reader below relies on; only lines the change added are read. */
const PATCH_FLAGS = [
  '--no-color', '--no-ext-diff', '--no-textconv', '--no-relative', '--submodule=short',
  '-M', '-U0', '--inter-hunk-context=0', '--src-prefix=a/', '--dst-prefix=b/',
];
const PATCH_PATHS = ['--', ':(top,exclude,glob)**/node_modules/**'];

/** Which files of a patch gained something that looks like a secret, and what kind. */
function secretsInPatch(patch: string): Map<string, Set<string>> {
  const byFile = new Map<string, Set<string>>();
  let file = '';
  let added: string[] = [];
  let oldLeft = 0;
  let newLeft = 0;
  const flush = () => {
    if (added.length > 0 && !LOCK_FILE.test(file) && !IGNORED_DIR.test(file)) {
      for (const label of secretsIn(added)) byFile.set(file, (byFile.get(file) ?? new Set()).add(label));
    }
    added = [];
  };
  for (const line of patch.split('\n')) {
    // Inside a hunk the header's line counts decide — an added "++ x" is not a file header.
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith('+')) {
        newLeft--;
        added.push(line.slice(1));
      } else if (line.startsWith('-')) oldLeft--;
      else if (!line.startsWith('\\')) {
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      flush();
      oldLeft = Number(hunk[1] ?? 1);
      newLeft = Number(hunk[2] ?? 1);
    } else if (line.startsWith('+++ ')) {
      flush();
      file = patchPath(line.slice(4));
    }
  }
  flush();
  return byFile;
}

function findSecrets(cwd: string, baseSha: string, headSha: string): ChangeFinding[] {
  const patch = git(cwd, ['-c', 'core.quotePath=false', 'diff', ...PATCH_FLAGS, baseSha, headSha, ...PATCH_PATHS]);
  return [...secretsInPatch(patch)].map(([path, labels]) => ({
    kind: 'secret' as const,
    file: path,
    detail: `${path} 파일에 비밀값으로 보이는 내용(${[...labels].join(', ')})이 새로 들어갔어요.`,
  }));
}

/**
 * Whether anything a push of `headSha` would send added a secret. Every commit
 * GitHub does not have yet goes along — one a later commit cleaned up, an
 * earlier task's, the owner's saved work — so each is read, not just the two
 * ends of this run. A folder that never fetched from origin says nothing about
 * what GitHub has; then the run's own commits (from `baseSha`) are read.
 * 'unknown' = git could not say, which must not be read as clean.
 */
export function secretsInCommits(cwd: string, baseSha: string | null, headSha: string): 'found' | 'none' | 'unknown' {
  try {
    const fetched = git(cwd, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes/origin']).trim() !== '';
    const sent = fetched ? [headSha, '--not', '--remotes=origin'] : baseSha ? [`${baseSha}..${headSha}`] : null;
    if (!sent) return 'none';
    const patch = git(cwd, [
      '-c', 'core.quotePath=false',
      'log', '--format=', '-p', '--diff-merges=first-parent', ...PATCH_FLAGS, ...sent, ...PATCH_PATHS,
    ]);
    return secretsInPatch(patch).size > 0 ? 'found' : 'none';
  } catch (err) {
    console.warn(`[change-checks] 커밋 기록의 비밀값을 검사하지 못했어요 (${headSha.slice(0, 7)}): ${shortGitOutput(gitErrorOutput(err))}`);
    return 'unknown';
  }
}

// --- the report ---------------------------------------------------------------------

export function inspectRunChanges(cwd: string, baseSha: string, headSha: string): ChangeReport {
  try {
    const changes = changedFiles(cwd, baseSha, headSha);
    let tests: boolean | undefined;
    const hadTests = () => (tests ??= filesAt(cwd, baseSha).some(isTestFile));
    let names: Set<string> | undefined;
    const localNames = () =>
      (names ??= new Set(
        filesAt(cwd, headSha)
          .filter((p) => /(^|\/)package\.json$/.test(p))
          .flatMap((p) => {
            const name = parsePackage(git(cwd, ['cat-file', 'blob', `${headSha}:${p}`]), p)?.name;
            return typeof name === 'string' ? [name] : [];
          }),
      ));

    const findings = changes
      // Kept while either side is ours: moving a test into node_modules still removes it.
      .filter((c) => [c.before, c.after].some((side) => side && !IGNORED_DIR.test(side.path)))
      .flatMap((c) => [
        ...inspectTestFile(cwd, c),
        ...inspectTestSettings(cwd, c, hadTests),
        ...inspectManifest(cwd, c, localNames),
      ]);
    findings.push(...findSecrets(cwd, baseSha, headSha));
    findings.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
    return { checked: true, filesChanged: changes.length, findings };
  } catch (err) {
    console.warn(
      `[change-checks] 변경 내용을 검사하지 못했어요 (${baseSha.slice(0, 7)}..${headSha.slice(0, 7)}): ${shortGitOutput(gitErrorOutput(err))}`,
    );
    return { checked: false, filesChanged: 0, findings: [] };
  }
}

export function hasIntegrityConcern(report: ChangeReport): boolean {
  return report.findings.some((f) => f.kind.startsWith('test-'));
}

/** Keeps a large change from filling the reviewer's prompt. */
const REVIEWER_MAX_FINDINGS = 30;

export function renderChangeFindingsForReviewer(report: ChangeReport): string {
  if (report.findings.length === 0) return '';
  const more = report.findings.length - REVIEWER_MAX_FINDINGS;
  return [
    '## 자동 검사에서 걸린 변경',
    ...report.findings
      .slice(0, REVIEWER_MAX_FINDINGS)
      // A file name must not be able to start a line of its own in the prompt.
      .map((f) => `- [${KIND_LABEL[f.kind]}] ${f.detail.replace(/[\u0000-\u001f\u007f]+/g, ' ')}`),
    ...(more > 0 ? [`- … 외 ${more}건`] : []),
    '항목마다 이번 요청에 꼭 필요한 변경인지 직접 확인하고, 이유를 찾을 수 없으면 고치라고 돌려보내세요.',
  ].join('\n');
}
