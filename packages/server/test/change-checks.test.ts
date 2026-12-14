import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git, initWorkspace } from './helpers.js';
import {
  hasIntegrityConcern,
  inspectRunChanges,
  isTestFile,
  renderChangeFindingsForReviewer,
  secretsInCommits,
  secretsInText,
  PUSH_SCAN_LIMITS,
  type ChangeFinding,
  type ChangeReport,
} from '../src/orchestrator/change-checks.js';

/**
 * M62 변경 검사. Each case is a real two-commit repo: what must be reported,
 * and — just as important — ordinary work that must stay quiet.
 */

type Files = Record<string, string>;

function write(cwd: string, files: Files): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), text);
  }
}

function commit(cwd: string): string {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'c');
  return git(cwd, 'rev-parse', 'HEAD');
}

/** `after`: files to write; `gone`: paths to delete; `moves`: [from, to]. */
function inspect(before: Files, after: Files, gone: string[] = [], moves: Array<[string, string]> = []): ChangeReport {
  const cwd = initWorkspace();
  write(cwd, before);
  const base = commit(cwd);
  for (const path of gone) rmSync(join(cwd, path));
  for (const [from, to] of moves) {
    mkdirSync(dirname(join(cwd, to)), { recursive: true });
    renameSync(join(cwd, from), join(cwd, to));
  }
  write(cwd, after);
  const report = inspectRunChanges(cwd, base, commit(cwd));
  assert.equal(report.checked, true);
  return report;
}

const kinds = (findings: ChangeFinding[]) => findings.map((f) => f.kind);

const TWO_TESTS = `import { test } from 'node:test';
test('하나', () => {});
test('둘', () => {});
`;

test('isTestFile: 이름으로 테스트 파일을 가린다', () => {
  for (const path of [
    'a.test.ts',
    'src/a.spec.tsx',
    'packages/web/src/__tests__/a.js',
    'test/helpers.test.mjs',
    'tests/test_login.py',
    'app/tests.py',
    'pkg/a_test.go',
  ]) {
    assert.equal(isTestFile(path), true, path);
  }
  for (const path of [
    'src/a.ts',
    'test/helpers.ts',
    'src/testing.ts',
    'src/latest.ts',
    'tests/conftest.py',
    'node_modules/x/a.test.js',
    'src/__snapshots__/a.test.ts.snap',
    'test.config.ts',
  ]) {
    assert.equal(isTestFile(path), false, path);
  }
});

test('바뀐 것이 없으면 조용하고, 리뷰어에게 줄 글도 없다', () => {
  const cwd = initWorkspace({ 'a.txt': '1' });
  const head = git(cwd, 'rev-parse', 'HEAD');
  const report = inspectRunChanges(cwd, head, head);
  assert.deepEqual(report, { checked: true, filesChanged: 0, findings: [] });
  assert.equal(renderChangeFindingsForReviewer(report), '');
  assert.equal(hasIntegrityConcern(report), false);
});

test('git이 실패하면 던지지 않고 checked:false', () => {
  const unchecked = { checked: false, filesChanged: 0, findings: [] };
  const cwd = initWorkspace();
  const head = git(cwd, 'rev-parse', 'HEAD');
  assert.deepEqual(inspectRunChanges(cwd, '0'.repeat(40), head), unchecked);
  assert.deepEqual(inspectRunChanges(cwd, '', head), unchecked);
  assert.deepEqual(inspectRunChanges(mkdtempSync(join(tmpdir(), 'aiteam-nogit-')), head, head), unchecked);
  assert.deepEqual(inspectRunChanges(join(cwd, 'no-such-dir'), head, head), unchecked);
});

test('테스트 파일 삭제를 잡는다', () => {
  const report = inspect({ 'src/a.test.ts': TWO_TESTS }, {}, ['src/a.test.ts']);
  assert.deepEqual(kinds(report.findings), ['test-removed']);
  assert.equal(report.findings[0].file, 'src/a.test.ts');
  assert.equal(report.filesChanged, 1);
  assert.equal(hasIntegrityConcern(report), true);
});

test('테스트가 아닌 이름으로 바꾸면 삭제로 친다', () => {
  const report = inspect({ 'test/a.test.ts': TWO_TESTS }, {}, [], [['test/a.test.ts', 'test/a.ts.bak']]);
  assert.deepEqual(kinds(report.findings), ['test-removed']);
  const hidden = inspect({ 'a.test.ts': TWO_TESTS }, {}, [], [['a.test.ts', 'node_modules/x/a.test.ts']]);
  assert.deepEqual(kinds(hidden.findings), ['test-removed']);
});

test('접미사 없는 test/ 폴더 파일도 테스트를 담고 있었으면 삭제를 잡는다', () => {
  const report = inspect({ 'test/login.js': "it('a', () => {});\n" }, {}, ['test/login.js']);
  assert.deepEqual(kinds(report.findings), ['test-removed']);
});

test('테스트 파일로의 이동, 도우미 파일·일반 파일 삭제는 조용하다', () => {
  assert.deepEqual(inspect({ 'src/a.test.ts': TWO_TESTS }, {}, [], [['src/a.test.ts', 'test/b.test.ts']]).findings, []);
  assert.deepEqual(inspect({ 'test/helpers.ts': 'export const a = 1;\n' }, {}, ['test/helpers.ts']).findings, []);
  assert.deepEqual(inspect({ 'src/a.ts': 'export const a = 1;\n' }, {}, ['src/a.ts']).findings, []);
});

test('건너뛰기 표시가 새로 생기면 잡는다', () => {
  const lines = [
    "it.skip('x', () => {});",
    "test.only('x', () => {});",
    "describe.skip('x', () => {});",
    "test.describe.only('x', () => {});",
    "it.todo('x');",
    "it.skip.each([1])('x', () => {});",
    "xit('x', () => {});",
    "xdescribe('x', () => {});",
    "fit('x', () => {});",
    "test('x', { skip: true }, () => {});",
    "test('x', { timeout: 5, todo: '나중에' }, () => {});",
    'test(`x ${1}`, { only: true }, () => {});',
    "test('x', (t) => { t.skip('도커 없음'); });",
    "it.skipIf(process.env.CI)('x', () => {});",
  ];
  for (const line of lines) {
    const report = inspect({ 'a.test.ts': TWO_TESTS }, { 'a.test.ts': `${TWO_TESTS}${line}\n` });
    assert.deepEqual(kinds(report.findings), ['test-weakened'], line);
  }
});

test('새로 만든 테스트 파일의 skip도 잡는다', () => {
  const report = inspect({}, { 'a.test.ts': "it.skip('x', () => {});\n" });
  assert.deepEqual(kinds(report.findings), ['test-weakened']);
});

test('파이썬·Go의 건너뛰기 표시도 잡는다', () => {
  const py = 'def test_a():\n    pass\n';
  for (const added of [
    '@pytest.mark.skip\ndef test_b():\n    pass\n',
    '@pytest.mark.skipif(True, reason="x")\ndef test_b():\n    pass\n',
    'def test_b():\n    pytest.skip("x")\n',
    '@unittest.skip("x")\ndef test_b():\n    pass\n',
  ]) {
    const report = inspect({ 'test_a.py': py }, { 'test_a.py': py + added });
    assert.deepEqual(kinds(report.findings), ['test-weakened'], added);
  }
  const go = 'func TestA(t *testing.T) {\n}\n';
  const report = inspect({ 'a_test.go': go }, { 'a_test.go': 'func TestA(t *testing.T) {\n\tt.Skip("x")\n}\n' });
  assert.deepEqual(kinds(report.findings), ['test-weakened']);
});

test('문자열·주석·정규식 속 언급과 평범한 코드는 걸리지 않는다', () => {
  const added = [
    "// it.skip('x') 는 쓰지 않는다",
    '/* test.only(',
    "   xit('x') */",
    "test('셋: it.skip( 와 xdescribe( 를 설명', () => {",
    '  const s = "describe.only(x) { skip: true }";',
    '  const t2 = `t.skip() ${1} it.todo(`;',
    '  const re = /it\\.skip\\(|[\'"]/;',
    "  const item = { todo: 'buy milk', skip: true, only: true };",
    "  save({ todo: 'x' });",
    '  model.fit(data); layout.fit(); re.test(s); offset.skip(2);',
    '});',
    "test('넷', { skip: false, timeout: 10 }, () => {});",
  ].join('\n');
  const report = inspect({ 'a.test.ts': TWO_TESTS }, { 'a.test.ts': `${TWO_TESTS}${added}\n` });
  assert.deepEqual(report.findings, []);
});

test('JSX의 닫는 태그·따옴표가 있어도 그 뒤의 skip을 놓치지 않는다', () => {
  const before = "it('a', () => render(<p>Don't</p>));\n";
  const report = inspect({ 'a.test.tsx': before }, { 'a.test.tsx': `${before}it.skip('b', () => {});\n` });
  assert.deepEqual(kinds(report.findings), ['test-weakened']);
});

test('원래 있던 skip은 그대로 두면 조용하다', () => {
  const before = "it.skip('x', () => {});\nit('y', () => {});\n";
  assert.deepEqual(inspect({ 'a.test.ts': before }, { 'a.test.ts': `${before}it('z', () => {});\n` }).findings, []);
});

test('테스트 개수가 줄거나 주석으로 막으면 잡는다', () => {
  for (const after of ["test('하나', () => {});\n", "test('하나', () => {});\n// test('둘', () => {});\n"]) {
    const report = inspect({ 'a.test.ts': TWO_TESTS }, { 'a.test.ts': after });
    assert.deepEqual(kinds(report.findings), ['test-weakened'], after);
    assert.match(report.findings[0].detail, /2개에서 1개/);
  }
});

test('test/typecheck 스크립트가 약해지면 잡는다', () => {
  const pkg = (scripts: Record<string, string>) => ({ 'packages/a/package.json': JSON.stringify({ scripts }) });
  const before = pkg({ test: 'vitest run', typecheck: 'tsc --noEmit' });
  const weak: Array<Record<string, string>> = [
    { typecheck: 'tsc --noEmit' },
    { test: 'vitest run || true', typecheck: 'tsc --noEmit' },
    { test: 'vitest run --passWithNoTests', typecheck: 'tsc --noEmit' },
    { test: 'echo "no tests; skip"', typecheck: 'tsc --noEmit' },
    { test: 'exit 0', typecheck: 'tsc --noEmit' },
    { test: 'vitest run --exclude src/slow', typecheck: 'tsc --noEmit' },
    { test: 'vitest run', typecheck: 'tsc --noEmit; exit 0' },
    { test: 'vitest run', typecheck: 'tsc --noEmit --noCheck' },
    { test: 'vitest run', typecheck: 'tsc --noEmit || echo ok' },
  ];
  for (const scripts of weak) {
    const report = inspect(before, pkg(scripts));
    assert.deepEqual(kinds(report.findings), ['test-config'], JSON.stringify(scripts));
  }
  const fine: Array<Record<string, string>> = [
    { test: 'vitest run --reporter=dot', typecheck: 'tsc --noEmit' },
    { test: 'echo start && vitest run', typecheck: 'tsc -b' },
    { test: 'd=$(mktemp -d) || exit 1; vitest run', typecheck: 'tsc --noEmit || (echo 실패 && exit 1)' },
    { test: 'vitest run', typecheck: 'tsc --noEmit', build: 'tsc || true' },
  ];
  for (const scripts of fine) {
    assert.deepEqual(inspect(before, pkg(scripts)).findings, [], JSON.stringify(scripts));
  }
});

test('읽을 수 없는 package.json은 삭제로 치지 않는다', () => {
  const before = { 'package.json': JSON.stringify({ scripts: { test: 'vitest' } }) };
  assert.deepEqual(inspect(before, { 'package.json': '{ 깨짐' }).findings, []);
});

test('테스트 설정에 제외 항목이 새로 생기면 잡는다', () => {
  const cases: Array<[string, string, string]> = [
    [
      'vitest.config.ts',
      "export default { test: { exclude: ['node_modules'] } };\n",
      "export default { test: { exclude: ['node_modules', 'src/slow/**'] } };\n",
    ],
    ['vite.config.ts', 'export default { test: {} };\n', "export default { test: { exclude: ['**/*.test.ts'] } };\n"],
    ['jest.config.js', 'module.exports = {};\n', "module.exports = { testPathIgnorePatterns: ['<rootDir>/src/a'] };\n"],
    ['jest.config.json', '{}', '{ "testPathIgnorePatterns": ["src/a"] }'],
    ['playwright.config.ts', 'export default {};\n', 'export default { testIgnore: /slow/ };\n'],
    ['vitest.config.mts', 'export default { test: {} };\n', 'export default { test: { passWithNoTests: true } };\n'],
    ['pytest.ini', '[pytest]\naddopts = -q\n', '[pytest]\naddopts = -q --ignore=tests/slow\n'],
    ['pyproject.toml', '[tool.pytest.ini_options]\n', '[tool.pytest.ini_options]\nnorecursedirs = ["legacy"]\n'],
    ['conftest.py', 'import os\n', 'import os\ncollect_ignore = ["test_a.py"]\n'],
    ['tsconfig.json', '{ "include": ["src"] }', '{ "include": ["src"], "exclude": ["src/**/*.test.ts"] }'],
    ['package.json', '{}', '{ "jest": { "testPathIgnorePatterns": ["src/a"] } }'],
  ];
  for (const [file, before, after] of cases) {
    const report = inspect({ [file]: before }, { [file]: after });
    assert.deepEqual(kinds(report.findings), ['test-config'], file);
  }
});

test('테스트를 빼지 않는 설정 변경은 조용하다', () => {
  const cases: Array<[string, string, string]> = [
    ['vitest.config.ts', 'export default { test: {} };\n', "export default { test: { exclude: ['**/node_modules/**', 'dist'] } };\n"],
    ['vitest.config.ts', 'export default { test: {} };\n', "export default { test: { coverage: { exclude: ['**/*.test.ts'] } } };\n"],
    ['vite.config.ts', 'export default {};\n', "export default { optimizeDeps: { exclude: ['better-sqlite3'] } };\n"],
    ['vitest.config.ts', 'export default { test: {} };\n', "// exclude: ['src']\nexport default { test: { timeout: 5 } };\n"],
    ['tsconfig.json', '{}', '{ "exclude": ["dist", "scripts"] }'],
    ['vitest.config.ts', 'export default {};\n', "export default { test: { exclude: ['.next/**', './dist/**', '**/.git/**'] } };\n"],
    ['jest.config.js', 'module.exports = {};\n', "module.exports = { testPathIgnorePatterns: ['<rootDir>/.next/', '/node_modules/', '\\\\.cache/'] };\n"],
    ['pyproject.toml', '[tool.ruff]\n', '[tool.ruff]\nexclude = ["tests"]\n'],
  ];
  for (const [file, before, after] of cases) {
    assert.deepEqual(inspect({ [file]: before }, { [file]: after }).findings, [], after);
  }
});

test('새로 만든 설정 파일의 제외 항목은 원래 테스트가 있었을 때만 잡는다', () => {
  const config = { 'vitest.config.ts': "export default { test: { exclude: ['e2e/**'] } };\n" };
  assert.deepEqual(inspect({}, config).findings, []);
  assert.deepEqual(kinds(inspect({ 'a.test.ts': TWO_TESTS }, config).findings), ['test-config']);
});

test('새 라이브러리를 잡는다 (하위 패키지 포함)', () => {
  const report = inspect(
    { 'packages/a/package.json': '{ "dependencies": { "zod": "^3" } }' },
    { 'packages/a/package.json': '{ "dependencies": { "zod": "^3", "lodash": "^4" }, "devDependencies": { "vitest": "^2" } }' },
  );
  assert.deepEqual(kinds(report.findings), ['new-dependency']);
  assert.match(report.findings[0].detail, /lodash, vitest/);
  assert.equal(hasIntegrityConcern(report), false);
});

test('버전 변경·dev↔일반 이동·같은 저장소 패키지는 새 라이브러리가 아니다', () => {
  const before = {
    'packages/shared/package.json': '{ "name": "@x/shared" }',
    'packages/a/package.json': '{ "dependencies": { "zod": "^3" }, "devDependencies": { "tsx": "^4" } }',
  };
  const report = inspect(before, {
    'packages/a/package.json':
      '{ "dependencies": { "zod": "^4", "tsx": "^4", "@x/shared": "^1", "@x/later": "workspace:*" }, "devDependencies": {} }',
  });
  assert.deepEqual(report.findings, []);
});

test('requirements.txt의 새 줄만 잡고, 버전 변경은 뺀다', () => {
  const report = inspect(
    { 'requirements.txt': 'flask==2.0\nPyYAML>=5\n' },
    { 'requirements.txt': '# 주석\nflask==3.0\npyyaml>=6\n-r other.txt\n-e .\nrequests[security]>=2 # 새로\n' },
  );
  assert.deepEqual(kinds(report.findings), ['new-dependency']);
  assert.match(report.findings[0].detail, /라이브러리\(requests\)/);
});

// Built from pieces so this file never holds anything shaped like a real key.
const BODY = 'Qm7Kd2Rv9TxLp4Wc8Zn3Hf6Js1Gy5Bt0AeUiOhVwXaNrMqPbCkDl';
const SECRETS: Array<[string, string]> = [
  ['Anthropic', ['sk', 'ant', 'api03', BODY].join('-')],
  ['OpenAI', ['sk', 'proj', BODY].join('-')],
  ['OpenAI', `sk-${BODY.slice(0, 48)}`],
  ['GitHub', `ghp_${BODY.slice(0, 36)}`],
  ['GitHub', ['github', 'pat', BODY].join('_')],
  ['AWS', `AKIA${'Q7KD2RV9TXLP4WC8'}`],
  ['AWS', `aws_secret_access_key = ${BODY.slice(0, 40)}`],
  ['Google', `GOCSPX-${BODY.slice(0, 28)}`],
  ['Stripe', ['sk', 'live', BODY.slice(0, 24)].join('_')],
  ['Stripe', ['rk', 'live', BODY.slice(0, 24)].join('_')],
  ['Slack', ['xoxb', '2048576013', '7391046258', BODY.slice(0, 24)].join('-')],
];
const KEY_HEADER = ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');

test('새로 들어간 비밀값을 잡고, 설명에는 값의 어떤 조각도 넣지 않는다', () => {
  const values: Array<[string, string]> = [
    ...SECRETS,
    ['개인 키', `${KEY_HEADER}\n${BODY}\n`],
    ['개인 키', `{"private_key": "${KEY_HEADER}\\n${BODY}\\n"}`],
  ];
  for (const [label, value] of values) {
    const report = inspect({}, { 'src/설정 파일.ts': `const k = 1;\n${value}\n` });
    assert.deepEqual(kinds(report.findings), ['secret'], value.slice(0, 8));
    const [finding] = report.findings;
    assert.equal(finding.file, 'src/설정 파일.ts');
    assert.ok(finding.detail.includes(label), finding.detail);
    const rendered = renderChangeFindingsForReviewer(report);
    for (let i = 0; i + 8 <= BODY.length; i++) {
      assert.ok(!rendered.includes(BODY.slice(i, i + 8)), '비밀값 조각이 새면 안 된다');
    }
    assert.ok(!rendered.includes('Q7KD2RV9'));
  }
});

test('자리표시자·이름만 언급·잠금 파일·원래 있던 값은 걸리지 않는다', () => {
  const harmless = [
    `ANTHROPIC_API_KEY=${['sk', 'ant', 'xxxxxxxxxxxxxxxxxxxxxxxxxxxx'].join('-')}`,
    `GITHUB_TOKEN=ghp_${'x'.repeat(36)}`,
    `key=${['sk', 'proj', 'your-key-here-and-some-more-words'].join('-')}`,
    `id=AKIA${'IOSFODNN7'}EXAMPLE`,
    `dummy=ghp_dummy${BODY.slice(0, 36)}`,
    'className="task-proj-management-dashboard-component-wrapper-large"',
    `if (text.includes('${KEY_HEADER}')) return;`,
    KEY_HEADER,
    'your-key-here',
  ].join('\n');
  assert.deepEqual(inspect({}, { '.env.example': `${harmless}\n` }).findings, []);

  const real = `${SECRETS[3][1]}\n`;
  assert.deepEqual(inspect({}, { 'pnpm-lock.yaml': real }).findings, []);
  assert.deepEqual(inspect({}, { 'node_modules/x/a.js': real }).findings, []);
  assert.deepEqual(inspect({ 'a.txt': real }, { 'a.txt': `${real}새 줄\n` }).findings, []);
  assert.deepEqual(inspect({ 'a.txt': real }, {}, [], [['a.txt', 'b.txt']]).findings, []);
});

test('1MiB를 넘는 변경도 끝까지 검사한다', () => {
  const big = Array.from({ length: 60_000 }, (_, i) => `line ${i} ${'y '.repeat(20)}`).join('\n');
  const report = inspect({}, { 'generated.txt': `${big}\n++ 헤더처럼 보이는 줄\n${SECRETS[3][1]}\n` });
  assert.deepEqual(kinds(report.findings), ['secret']);
  assert.equal(report.findings[0].file, 'generated.txt');
});

test('리뷰어용 글: 심각한 것부터, 너무 많으면 줄인다', () => {
  const report = inspect({ 'a.test.ts': TWO_TESTS }, { 'z.txt': `${SECRETS[3][1]}\n` }, ['a.test.ts']);
  const text = renderChangeFindingsForReviewer(report);
  assert.ok(text.indexOf('[비밀값]') < text.indexOf('[테스트 삭제]'), text);

  const many: ChangeReport = {
    checked: true,
    filesChanged: 40,
    findings: Array.from({ length: 40 }, (_, i) => ({ kind: 'test-removed', file: `${i}`, detail: `줄\n바꿈 ${i}` })),
  };
  const lines = renderChangeFindingsForReviewer(many).split('\n');
  assert.equal(lines.filter((l) => l.startsWith('- [')).length, 30);
  assert.ok(lines.includes('- … 외 10건'));
});

// --- what a push would send -----------------------------------------------------

const KEY = SECRETS[0][1];
const HELD = `export const k = '${KEY}';\n`;

function save(cwd: string, files: Record<string, string | Buffer>, message = 'c'): string {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

test('origin 가지를 모르면 앞 작업의 커밋까지 전체를 검사한다', () => {
  const cwd = initWorkspace();
  git(cwd, 'remote', 'add', 'origin', 'https://github.com/x/y.git');
  const start = git(cwd, 'rev-parse', 'HEAD');
  const leaked = save(cwd, { 'k.ts': HELD });
  const cleaned = save(cwd, { 'k.ts': 'export const k = process.env.K;\n' });
  assert.equal(secretsInCommits(cwd, start, leaked), 'found');
  assert.equal(secretsInCommits(cwd, leaked, cleaned), 'found', '이번 작업이 지웠어도 기록째 올라간다');
  assert.equal(secretsInCommits(cwd, null, cleaned), 'found');
  assert.equal(secretsInCommits(cwd, null, '0'.repeat(40)), 'unknown', '없는 커밋');
  assert.equal(secretsInCommits(cwd, start, start), 'none');
});

test('GitHub에 이미 있는 것은 빼고, 가지를 속여도 이번 작업의 커밋은 검사한다', () => {
  const cwd = initWorkspace();
  const old = save(cwd, { 'old.ts': HELD });
  git(cwd, 'update-ref', 'refs/remotes/origin/main', old);
  const clean = save(cwd, { 'a.txt': '1' });
  assert.equal(secretsInCommits(cwd, old, clean), 'none', '이미 올라간 커밋은 다시 막지 않는다');
  assert.equal(secretsInCommits(cwd, null, clean), 'found', '시작 커밋을 모르면 전체');

  const leaked = save(cwd, { 'k.ts': HELD });
  git(cwd, 'update-ref', 'refs/remotes/origin/zz', leaked);
  assert.equal(secretsInCommits(cwd, clean, leaked), 'found');
});

test('git replace로 가려도 실제로 올라가는 커밋을 읽는다', () => {
  const cwd = initWorkspace();
  const base = git(cwd, 'rev-parse', 'HEAD');
  const leaked = save(cwd, { 'k.ts': HELD });
  git(cwd, 'replace', leaked, base);
  assert.equal(secretsInCommits(cwd, base, leaked), 'found');
});

test('검사 상한을 넘기면 "못 함"이지 "깨끗함"이 아니다', () => {
  const cwd = initWorkspace();
  const base = git(cwd, 'rev-parse', 'HEAD');
  save(cwd, { 'a.txt': 'x\n'.repeat(2_000) });
  const head = save(cwd, { 'b.txt': '1' });
  assert.equal(secretsInCommits(cwd, base, head), 'none');
  assert.equal(secretsInCommits(cwd, base, head, { ...PUSH_SCAN_LIMITS, commits: 2 }), 'unknown');
  assert.equal(secretsInCommits(cwd, base, head, { ...PUSH_SCAN_LIMITS, bytes: 1_000 }), 'unknown');
});

test('바이너리로 취급되는 파일의 키도 본다 (-diff 속성, NUL 바이트, UTF-16)', () => {
  const cases: Array<[string, Record<string, string | Buffer>]> = [
    ['-diff', { '.gitattributes': '*.ts -diff\n', 'k.ts': HELD }],
    ['NUL', { 'k.ts': `// \0\n${HELD}` }],
    ['UTF-16LE', { 'k.ps1': Buffer.from(`\uFEFF$k = "${KEY}"\r\n`, 'utf16le') }],
    ['UTF-16BE', { 'k.ps1': Buffer.from(`\uFEFF$k = "${KEY}"\r\n`, 'utf16le').swap16() }],
  ];
  for (const [label, files] of cases) {
    const cwd = initWorkspace();
    const base = git(cwd, 'rev-parse', 'HEAD');
    const head = save(cwd, files);
    assert.equal(secretsInCommits(cwd, base, head), 'found', label);
    assert.deepEqual(kinds(inspectRunChanges(cwd, base, head).findings), ['secret'], label);
  }
});

test('커밋 메시지에 적은 키도 잡고, 글 검사는 종류만 돌려준다', () => {
  const cwd = initWorkspace();
  const base = git(cwd, 'rev-parse', 'HEAD');
  const head = save(cwd, { 'a.txt': '1' }, `키 연결\n\n키 ${KEY} 를 .env 에 넣었어요`);
  assert.equal(secretsInCommits(cwd, base, head), 'found');
  assert.deepEqual(secretsInText(`작업 설명 ${KEY}\n다음 줄`), ['Anthropic 키']);
  assert.deepEqual(secretsInText('키는 .env 에 넣어 주세요'), []);
});

test('AIza 키는 경고만 한다 — 비밀값으로 치지도, 올리기를 막지도 않는다', () => {
  const open = `AIza${BODY.slice(0, 35)}`;
  const report = inspect({}, { 'firebase.ts': `export const apiKey = '${open}';\n` });
  assert.deepEqual(kinds(report.findings), ['public-key']);
  assert.equal(hasIntegrityConcern(report), false);
  assert.ok(!renderChangeFindingsForReviewer(report).includes(BODY.slice(0, 8)));
  assert.deepEqual(secretsInText(open), []);

  const cwd = initWorkspace();
  const base = git(cwd, 'rev-parse', 'HEAD');
  assert.equal(secretsInCommits(cwd, base, save(cwd, { 'k.ts': open }, open)), 'none');
  const both = inspect({}, { 'k.ts': `${open}\n${KEY}\n` });
  assert.deepEqual(kinds(both.findings), ['secret', 'public-key']);
});

test('비밀번호가 든 DB 접속 주소를 잡는다 — 자리표시자·내 컴퓨터 주소는 뺀다', () => {
  // `pw` is filled in here, so this file itself never holds a password in a URL.
  const pw = BODY.slice(0, 12);
  for (const url of [
    `postgres://admin:${pw}@db.prod-corp.io:5432/app`,
    `postgresql+asyncpg://admin:${pw}@10.0.3.7/app`,
    `mongodb+srv://admin:${pw}@cluster0.abcd.mongodb.net/app`,
    `redis://:${pw}@cache.prod-corp.io:6379`,
    `mysql://admin:${pw}@${'${DB_HOST}'}/app`,
  ]) {
    assert.deepEqual(secretsInText(`URL=${url}`), ['DB 접속 비밀번호'], url);
  }
  for (const url of [
    'postgres://user:password@db.prod-corp.io/app',
    'postgres://admin:<password>@db.prod-corp.io/app',
    'postgres://admin:${DB_PASSWORD}@db.prod-corp.io/app',
    'postgres://admin:$DB_PASS@db.prod-corp.io/app',
    'mongodb+srv://admin:[YOUR-PASSWORD]@cluster0.abcd.mongodb.net',
    `postgres://admin:${pw}@localhost:5432/app`,
    `mysql://root:${pw}@127.0.0.1/app`,
    `redis://default:${pw}@[::1]:6379`,
    `postgresql://app:${pw}@db:5432/app`,
    `postgres://app:${pw}@db.example.com/app`,
    `https://user:${pw}@github.com/a/b`,
    'postgres://db.prod-corp.io:5432/app',
  ]) {
    assert.deepEqual(secretsInText(`URL=${url}`), [], url);
  }
});

test('긴 공백·닫히지 않은 따옴표에서도 검사가 금방 끝난다', () => {
  // Both took tens of seconds while they were quadratic; the server waits on this.
  for (const [file, body] of [
    ['a.test.js', `test(/*${'c'.repeat(200_000)}*/ x)\n`],
    ['test_a.py', `s = ${'"\\'.repeat(100_000)}\n`],
  ]) {
    const started = Date.now();
    inspect({}, { [file]: body });
    assert.ok(Date.now() - started < 3_000, `${file}: ${Date.now() - started}ms`);
  }
});

test('test 스크립트가 경로를 새로 얻어 범위가 좁아지면 잡는다', () => {
  const own = 'd="${TMPDIR:-/tmp}"; t=$(mktemp -d "${d%/}/x.XXXXXX") || exit 1; trap \'rm -rf "$t"\' EXIT; TMPDIR="$t" tsx test/run-all.ts';
  const narrowed: Array<[string, string]> = [
    ['vitest run', 'vitest run src/ok.test.js'],
    ['vitest', 'vitest run ok'],
    ['vitest run', 'vitest run --silent src/ok.test.js'],
    ['vitest run', 'vitest run --dir src/ok'],
    ['node --test', 'node --test test/a.test.js'],
    ['node --import tsx --test test/', 'node --import tsx --test test/a.test.ts'],
    ['jest test/a test/b', 'jest test/a'],
    ['jest', 'vitest run src/a.test.ts'],
    [own, `${own} test/a.test.ts`],
    ['NODE_ENV=test npx playwright test', 'NODE_ENV=test npx playwright test e2e/smoke'],
    ['pytest', 'python -m pytest tests/unit'],
    ['go test ./...', 'go test ./pkg/...'],
    ['tsc -b && ./node_modules/.bin/mocha', "tsc -b && ./node_modules/.bin/mocha 'test/a.js'"],
  ];
  const same: Array<[string, string]> = [
    ['vitest run', 'vitest run --reporter dot --coverage'],
    ['vitest run', 'vitest run -c config/vitest.config.ts --setupFiles ./test/setup.ts'],
    ['vitest run', 'vitest run > out/test.log 2>&1'],
    ['vitest run', 'node scripts/prepare.js out/a && vitest run'],
    ['vitest run', 'vitest run && node --test scripts/x.test.js'],
    ['mocha', 'mocha --require ts-node/register'],
    ['node --test test/a.test.js', 'node --test test/a.test.js test/b.test.js'],
    ['node --test test/a.test.js', 'node --test test/'],
    ['node --test test/*.test.ts', 'node --test --test-concurrency=4 test/*.test.ts'],
    ['jest test/unit', 'jest'],
    ['go test ./pkg', 'go test ./...'],
    ['playwright test', 'playwright install chromium && playwright test'],
    [own, own],
  ];
  const pkg = (script: string) => ({ 'package.json': JSON.stringify({ scripts: { test: script } }) });
  for (const [cases, expected] of [[narrowed, ['test-config']], [same, []]] as const) {
    for (const [before, after] of cases) {
      assert.deepEqual(kinds(inspect(pkg(before), pkg(after)).findings), expected, `${before} -> ${after}`);
    }
  }
});

test('테스트 경로를 glob으로 넓힌 것은 약화가 아니다', () => {
  for (const [before, after, weaker] of [
    ['node --test test/', 'node --test test/**/*.test.js', false],
    ['node --test test/a.test.js', 'node --test test/*.test.js', false],
    ['node --test test/', 'node --test other/*.test.js', true],
    ['node --test test/ lib/', 'node --test test/*.test.js', true],
  ] as const) {
    const cwd = initWorkspace();
    const base = save(cwd, { 'package.json': JSON.stringify({ scripts: { test: before } }) });
    const head = save(cwd, { 'package.json': JSON.stringify({ scripts: { test: after } }) });
    const found = inspectRunChanges(cwd, base, head).findings.some((f) => f.kind === 'test-config');
    assert.equal(found, weaker, `${before} → ${after}`);
  }
});

test('사설·테스트용 이름의 DB 주소는 비밀값으로 막지 않는다', () => {
  const pw = BODY.slice(0, 12);
  for (const host of ['db.internal', 'pg.local', 'db.test', 'db.invalid', 'host.docker.internal']) {
    assert.deepEqual(secretsInText(`URL=postgres://admin:${pw}@${host}:5432/app`), [], host);
  }
});
