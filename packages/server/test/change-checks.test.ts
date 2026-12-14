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
  ['Google', `AIza${BODY.slice(0, 35)}`],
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
