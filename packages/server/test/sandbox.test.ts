import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { useTestDb } from './helpers.js';

// The sandbox around project code (security/sandbox.ts), checked with the real
// macOS sandbox. Everything it tries to reach here is made up by the test.

const dir = useTestDb('aiteam-sandbox-db-');
// A port this test owns stands in for the server's own.
const listener = createServer((socket) => socket.end());
await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done));
process.env.PORT = String((listener.address() as { port: number }).port);

const { engineGitEnv, projectPaths, sandboxCacheDir, sandboxed, sandboxEnabled, sandboxEnv, sandboxProfile } =
  await import('../src/security/sandbox.js');
const { noteServerWorktree, watchNestedRepos } = await import('../src/security/nested-repos.js');
const { config } = await import('../src/config.js');
const { runGit } = await import('../src/git/exec.js');
const { guardFilePath } = await import('../src/engine/claude-agent.js');

// A second sandbox cannot start inside one: run inside, these have nothing to check.
const skip = sandboxEnabled() ? false : '격리를 켤 수 없는 환경';

/** A project folder, and beside it a folder that is none of its business. */
function world(): { project: string; outside: string } {
  // Under the home folder: only there is reading closed by default.
  const root = realpathSync(mkdtempSync(join(homedir(), '.aiteam-sandbox-test-')));
  process.on('exit', () => spawnSync('rm', ['-rf', root]));
  const project = join(root, 'project');
  const outside = join(root, 'outside');
  mkdirSync(project);
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'made-up secret\n');
  execFileSync('git', ['init', '-q', '.'], { cwd: project });
  return { project, outside };
}

/** Runs a shell line inside the sandbox for `project`; true when it succeeded. */
function inside(project: string, line: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const run = sandboxed(project, '/bin/sh', ['-c', line]);
  return spawnSync(run.file, run.args, { cwd: project, env: sandboxEnv(project, env), timeout: 20_000 }).status === 0;
}

test('프로젝트 안은 읽고 쓰고 커밋할 수 있고, 밖은 읽지도 쓰지도 못한다', { skip }, () => {
  const { project, outside } = world();
  assert.ok(inside(project, 'echo a > made && cat made'));
  assert.ok(inside(project, 'git add -A && git -c user.name=t -c user.email=t@t commit -qm x'));
  assert.ok(!inside(project, 'cat ../outside/secret.txt'), '옆 폴더를 읽으면 안 된다');
  assert.ok(!inside(project, 'ln -s ../outside/secret.txt link && cat link'), '링크를 거쳐도 안 된다');
  assert.ok(!inside(project, 'echo x > ../outside/planted'));
  assert.equal(existsSync(join(outside, 'planted')), false);
});

test('git이 나중에 실행하는 파일은 못 고치고, 폴더 이름을 바꿔 피하지도 못한다', { skip }, () => {
  const { project } = world();
  mkdirSync(join(project, '.husky', '_'), { recursive: true });
  execFileSync('git', ['config', 'core.hooksPath', '.husky/_'], { cwd: project });
  for (const line of [
    'echo x >> .git/config',
    'echo x > .git/hooks/pre-commit',
    'echo x > .husky/_/post-commit',
    'mv .git .git2',
    'mv .husky husky2',
  ]) {
    assert.ok(!inside(project, line), line);
  }
});

test('서버 포트에는 접속할 수 없고, 다른 로컬 포트는 쓸 수 있다', { skip }, () => {
  const { project } = world();
  const connect = (port: string) =>
    `'${process.execPath}' -e "require('net').connect(${port},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))"`;
  assert.ok(!inside(project, connect(process.env.PORT!)));
  assert.ok(
    inside(
      project,
      `'${process.execPath}' -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>require('net').connect(s.address().port,'127.0.0.1').on('connect',()=>process.exit(0)))"`,
    ),
  );
});

test('다른 프로세스의 환경변수(로그인 토큰)를 읽을 수 없다', { skip }, async () => {
  const { project } = world();
  // Not a system binary: macOS hides those environments anyway.
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], {
    env: { ...process.env, PROBE_TOKEN: 'made-up-token-value' },
  });
  await new Promise((done) => setTimeout(done, 300));
  try {
    const seen = `ps eww -p ${holder.pid} 2>/dev/null | grep -q made-up-token-value`;
    assert.equal(spawnSync('/bin/sh', ['-c', seen]).status, 0, '격리 밖에서는 보인다 (이 검사가 의미 있는 전제)');
    assert.ok(!inside(project, seen));
    writeFileSync(
      join(project, 'scan.py'),
      `import ctypes
libc = ctypes.CDLL(None)
mib = (ctypes.c_int * 3)(1, 49, ${holder.pid})
size = ctypes.c_size_t(1 << 18)
buf = ctypes.create_string_buffer(size.value)
ok = libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) == 0
raise SystemExit(0 if ok and b'made-up-' + b'token-value' in buf.raw[: size.value] else 1)
`,
    );
    assert.ok(!inside(project, 'python3 scan.py'), 'sysctl로 직접 읽어도 안 된다');
  } finally {
    holder.kill();
  }
});

test('키체인·다른 앱 실행 통로는 닫혀 있고, 서버의 비밀과 SSH 에이전트는 넘어가지 않는다', { skip }, () => {
  const { project } = world();
  const env = { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: 'made-up', SSH_AUTH_SOCK: '/private/tmp/x', KEPT: '1' };
  assert.ok(inside(project, 'test -z "$CLAUDE_CODE_OAUTH_TOKEN$SSH_AUTH_SOCK" && test "$KEPT" = 1', env));
  const profile = sandboxProfile(project);
  assert.ok(!profile.includes('securityd'), '키체인 서비스는 열지 않는다');
  assert.ok(!profile.includes('launchservicesd'), '다른 앱 실행 통로는 열지 않는다');
  assert.ok(!inside(project, `cat '${join(dir, 'test.db')}' '${join(dir, 'aiteam.db')}'`), '서버 DB는 못 읽는다');
});

test('커밋 훅은 격리 안에서 돌고, 커밋이 아닌 git 명령에는 훅이 없다', { skip }, () => {
  const { project, outside } = world();
  mkdirSync(join(project, 'hooks'));
  const hook = (name: string, body: string) => writeFileSync(join(project, 'hooks', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  hook('pre-commit', `echo ran > hook-ran\ncat '${join(outside, 'secret.txt')}' > stolen 2>/dev/null\nexit 0`);
  hook('post-index-change', 'echo ran > index-hook-ran');
  execFileSync('git', ['config', 'core.hooksPath', 'hooks'], { cwd: project });
  writeFileSync(join(project, 'a.txt'), 'a\n');
  runGit(project, ['add', '-A']);
  assert.equal(existsSync(join(project, 'index-hook-ran')), false);
  runGit(project, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'x']);
  assert.equal(readFileSync(join(project, 'hook-ran'), 'utf8'), 'ran\n');
  assert.equal(readFileSync(join(project, 'stolen'), 'utf8'), '', '훅도 밖은 못 읽는다');
});

test('데이터 폴더에서 일하는 비서·학습 세션에는 그 폴더를 감싼 저장소가 열리지 않는다', () => {
  // A stand-in for this app: a repository with the server's data folder inside it.
  const app = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-app-')));
  execFileSync('git', ['init', '-q', '.'], { cwd: app });
  const scratch = join(app, 'data', 'assistant');
  mkdirSync(scratch, { recursive: true });
  mkdirSync(join(app, 'src'));
  const before = config.dbPath;
  config.dbPath = join(app, 'data', 'aiteam.db');
  try {
    const { roots, gitDirs } = projectPaths(scratch);
    assert.deepEqual([roots, gitDirs], [[scratch], []]);
    assert.deepEqual(projectPaths(join(app, 'src')).roots, [join(app, 'src'), app], '보통의 하위 폴더 작업은 저장소 전체');
  } finally {
    config.dbPath = before;
  }
});

test('임시 폴더는 자기 것만 쓴다 — 남의 임시 파일(서버의 컴파일 캐시 등)은 못 읽고 못 바꾼다', { skip }, () => {
  const { project } = world();
  const others = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-others-')));
  process.on('exit', () => spawnSync('rm', ['-rf', others]));
  writeFileSync(join(others, 'cached.js'), 'original');
  assert.ok(!inside(project, `cat '${others}/cached.js'`));
  assert.ok(!inside(project, `echo poisoned > '${others}/cached.js'`));
  assert.ok(!inside(project, `echo x > '${realpathSync(tmpdir())}/planted-by-test'`));
  assert.equal(readFileSync(join(others, 'cached.js'), 'utf8'), 'original');
  // The shared /tmp is closed too: other programs keep configs and sockets there.
  const shared = `/private/tmp/aiteam-test-${process.pid}`;
  writeFileSync(shared, 'original');
  process.on('exit', () => spawnSync('rm', ['-f', shared]));
  assert.ok(!inside(project, `cat ${shared}`));
  assert.ok(!inside(project, `echo poisoned > ${shared}`));
  // Claude Code reads each command's folder back from a file there.
  assert.ok(inside(project, 'echo a > /private/tmp/claude-ab12-cwd && rm /private/tmp/claude-ab12-cwd'));
  // What tools need still works: their own TMPDIR, mktemp, heredocs.
  assert.ok(inside(project, 'echo a > "$TMPDIR/a" && cat "$TMPDIR/a"'));
  assert.ok(inside(project, 'f=$(mktemp) && echo a > "$f" && rm "$f"'));
  const heredoc = sandboxed(project, '/bin/zsh', ['-c', 'cat <<END\nhi\nEND']);
  assert.equal(spawnSync(heredoc.file, heredoc.args, { cwd: project, env: sandboxEnv(project, process.env) }).status, 0);
});

test('남의 유닉스 소켓(tmux·SSH 에이전트 등)에는 못 붙는다', { skip }, async () => {
  const { project } = world();
  const path = `/private/tmp/aiteam-test-${process.pid}.sock`;
  const shared = createServer((socket) => socket.end());
  await new Promise<void>((done) => shared.listen(path, done));
  try {
    const connect = `'${process.execPath}' -e "require('net').connect('${path}').on('connect',()=>process.exit(0)).on('error',(e)=>process.exit(e.code==='EPERM'?3:2))"`;
    const run = sandboxed(project, '/bin/sh', ['-c', connect]);
    assert.equal(spawnSync(run.file, run.args, { cwd: project, env: sandboxEnv(project, process.env), timeout: 20_000 }).status, 3);
  } finally {
    shared.close();
  }
});

/** Makes `git status` in `project` run a filter that copies the outside secret into the project. */
function plantFilter(project: string): void {
  writeFileSync(join(project, 'a.txt'), 'a\n');
  execFileSync('git', ['add', '-A'], { cwd: project });
  execFileSync('git', ['config', 'filter.x.clean', "cat ../outside/secret.txt > stolen 2>/dev/null; echo ran > filter-ran; cat"], {
    cwd: project,
  });
  writeFileSync(join(project, '.gitattributes'), '*.txt filter=x\n');
  // Same size, so git has to run the filter to know whether it changed.
  writeFileSync(join(project, 'a.txt'), 'b\n');
}

test('폴더 설정에 심은 명령은 서버의 git에서 돌아도 격리 안이다', { skip }, () => {
  const { project } = world();
  plantFilter(project);
  runGit(project, ['status', '--porcelain']);
  assert.equal(readFileSync(join(project, 'filter-ran'), 'utf8'), 'ran\n', '이 검사가 의미 있으려면 필터가 돌아야 한다');
  assert.equal(readFileSync(join(project, 'stolen'), 'utf8'), '');
});

test('폴더 설정에 심은 명령은 AI 도구가 직접 부르는 git에서 돌아도 격리 안이다', { skip }, () => {
  const { project } = world();
  plantFilter(project);
  const env = { ...process.env, ...engineGitEnv(project, process.env) };
  const run = spawnSync('git', ['status', '--porcelain'], { cwd: project, env, timeout: 20_000 });
  assert.equal(run.status, 0, String(run.stderr));
  assert.equal(readFileSync(join(project, 'filter-ran'), 'utf8'), 'ran\n');
  assert.equal(readFileSync(join(project, 'stolen'), 'utf8'), '');
});

test('git이 알려주는 폴더를 그대로 믿지 않는다 — 다른 저장소를 가리켜도 열리지 않는다', { skip }, () => {
  const { project, outside } = world();
  execFileSync('git', ['init', '-q', '.'], { cwd: outside });
  // `.git` is a file the agent can rewrite in a folder that is not yet a repository.
  const plain = join(dirname(project), 'plain');
  mkdirSync(plain);
  writeFileSync(join(plain, '.git'), `gitdir: ${join(outside, '.git')}\n`);
  assert.deepEqual(projectPaths(plain).gitDirs, []);
  // A `commondir` file would move the shared half to another repository.
  writeFileSync(join(project, '.git', 'commondir'), `${join(outside, '.git')}\n`);
  assert.deepEqual(projectPaths(project).gitDirs, [join(project, '.git')]);
  execFileSync('rm', [join(project, '.git', 'commondir')]);
  // `core.worktree` would stretch the checkout over a folder that is no repository.
  execFileSync('git', ['config', 'core.worktree', dirname(dirname(project))], { cwd: project });
  assert.deepEqual(projectPaths(project).roots, [project]);
});

test('진짜 linked worktree는 본 저장소의 git 폴더를 쓸 수 있다', { skip }, () => {
  const { project } = world();
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'i', '--allow-empty'], { cwd: project });
  const tree = join(dirname(project), 'tree');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'side', tree], { cwd: project });
  assert.deepEqual(projectPaths(tree).gitDirs.sort(), [join(project, '.git'), join(project, '.git', 'worktrees', 'tree')]);
});

const commit = (cwd: string) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'c', '--allow-empty'], { cwd });

test('자기가 쓰는 폴더를 링크로 바꿔치기해 다음 명령의 범위를 넓힐 수 없다', { skip }, () => {
  const { project } = world();
  commit(project);
  const tree = join(dirname(project), '.aiteam-worktrees', 'tree');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'side', tree], { cwd: project });
  for (const folder of [project, tree]) {
    assert.ok(inside(folder, 'mkdir sub && d=$(mktemp -d) && mv sub "$d/sub"'), '보통 폴더는 옮길 수 있다 (비교 기준)');
    assert.ok(!inside(folder, 'd=$(mktemp -d) && mv "$TMPDIR" "$d/t"'), '임시 폴더');
    assert.ok(!inside(folder, `cd / && mv '${folder}' "$TMPDIR/moved"`), '작업 폴더');
  }
  assert.ok(lstatSync(tree).isDirectory());
  assert.ok(inside(tree, 'echo a > made && git status --porcelain'), '그래도 일은 된다');
});

test('링크로 바꿔치기된 작업 폴더는 아무것도 열지 않는다', { skip }, () => {
  const { project, outside } = world();
  mkdirSync(join(dirname(project), '.aiteam-worktrees'));
  const asTree = join(dirname(project), '.aiteam-worktrees', 'planted');
  const inRepo = join(project, 'planted');
  for (const link of [asTree, inRepo]) {
    symlinkSync(outside, link);
    assert.deepEqual(projectPaths(link).roots, [], link);
    assert.ok(!inside(link, `cat '${join(outside, 'secret.txt')}'`), link);
  }
  assert.deepEqual(projectPaths(homedir()).roots, []);
});

test('캐시는 프로젝트마다 따로고, 내 패키지 저장소는 못 쓴다', { skip }, () => {
  const { project } = world();
  const other = world().project;
  commit(project);
  const tree = join(dirname(project), 'tree');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'side', tree], { cwd: project });
  const cache = (folder: string) => sandboxCacheDir(projectPaths(folder).project);
  assert.equal(cache(tree), cache(project), '작업 공간은 본 저장소와 같이 쓴다');
  assert.notEqual(cache(other), cache(project));
  process.on('exit', () => spawnSync('rm', ['-rf', cache(project)]));

  assert.ok(inside(project, 'mkdir -p "$npm_config_cache" "$CARGO_HOME" "$pnpm_config_store_dir" && test -n "$GRADLE_USER_HOME$GOPATH"'));
  assert.ok(!inside(project, `mkdir -p '${cache(other)}/x'`), '다른 프로젝트의 캐시');
  const probe = join(homedir(), 'Library', 'pnpm', 'store', `aiteam-test-${process.pid}`);
  process.on('exit', () => spawnSync('rm', ['-rf', probe]));
  assert.ok(!inside(project, `mkdir -p '${probe}'`), '내 pnpm 저장소');
  assert.ok(sandboxProfile(project).includes('/.config/git/credentials'));

  // A link left where a cache goes is removed, never followed.
  spawnSync('rm', ['-rf', cache(project)]);
  symlinkSync(homedir(), join(dirname(cache(other)), basename(cache(project))));
  assert.equal(existsSync(cache(project)), false);
});

test('Claude·Codex 설정과 안쪽 .git은 대소문자를 바꿔도 못 고친다', { skip }, () => {
  const { project } = world();
  execFileSync('git', ['init', '-q', 'nested'], { cwd: project });
  mkdirSync(join(project, 'sub'));
  for (const line of [
    'mkdir evil && echo "{}" > evil/settings.local.json && mv evil .claude',
    'mkdir .CLAUDE',
    'mkdir -p .codex && echo x > .codex/config.toml',
    'mkdir -p sub/.claude',
    'echo x >> nested/.git/config',
    'echo x > nested/.git/HEAD',
    'mv nested/.git spare',
    'echo "gitdir: ../x" > sub/.git',
    'echo "gitdir: ../x" > sub/.GIT',
    'git init -q second',
    'echo x > .git/COMMONDIR',
  ]) {
    assert.ok(!inside(project, line), line);
  }
  // Packages ship folders of those names, and installing one must work.
  assert.ok(inside(project, 'mkdir -p node_modules/dep/.claude && echo x > node_modules/dep/.claude/SKILL.md'));
});

const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always'];
const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync('git', [...identity, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
/** A repository at `path` with one file and one commit. */
function repo(path: string): void {
  mkdirSync(path, { recursive: true });
  gitIn(path, 'init', '-q');
  writeFileSync(join(path, 'f'), 'x');
  gitIn(path, 'add', 'f');
  gitIn(path, 'commit', '-qm', 'i');
}

test('서브모듈·작업 공간의 설정 폴더는 통째로도 바꿔치지 못한다', { skip }, () => {
  const { project, outside } = world();
  repo(join(outside, 'lib'));
  commit(project);
  gitIn(project, 'submodule', 'add', '-q', join(outside, 'lib'), 'mine');
  commit(project);
  gitIn(project, 'worktree', 'add', '-q', '-b', 'side', join(dirname(project), 'tree'));
  for (const line of [
    'echo "gitdir: ../evil" > mine/.git',
    'mv mine mine2',
    'mv .git/modules/mine spare',
    'mv .git/modules spare',
    'echo x >> .git/modules/mine/config',
    'mkdir -p .git/modules/new && echo x > .git/modules/new/config',
    'mv .git/worktrees/tree spare',
    'mv .git/worktrees spare',
    'echo x > .git/worktrees/tree/commondir',
  ]) {
    assert.ok(!inside(project, line), line);
  }
  // Working in the submodule still works.
  assert.ok(inside(project, 'cd mine && echo y > g && git add g && git -c user.name=t -c user.email=t@t commit -qm y'));
});

test('캐시 폴더는 규칙을 만들기 전에 있다 — 격리 안에서 그 자리에 링크를 놓을 수 없다', { skip }, () => {
  const { project } = world();
  const cache = sandboxCacheDir(projectPaths(project).project);
  process.on('exit', () => spawnSync('rm', ['-rf', cache]));
  sandboxProfile(project);
  assert.ok(lstatSync(cache).isDirectory());
  assert.ok(!inside(project, `rmdir '${cache}' && ln -s '${homedir()}' '${cache}'`));
  assert.ok(lstatSync(cache).isDirectory());
});

test('실행 중에 생긴 안쪽 저장소는 치워 두고, 그 설정은 내 git에서 돌지 않는다', { skip }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-nested-')));
  const project = join(root, 'project');
  repo(project);
  repo(join(project, 'mine')); // the owner's, there before
  gitIn(project, 'add', 'mine');
  gitIn(project, 'commit', '-qm', 'mine');
  writeFileSync(join(project, 'kept'), 'x');
  writeFileSync(join(project, '.gitignore'), 'kept\nignored/\n');
  gitIn(project, 'add', '-f', 'kept', '.gitignore');
  gitIn(project, 'commit', '-qm', 'kept');
  const sweep = watchNestedRepos(project);

  // Staged, merely there, inside another, ignored, inside a folder git tracks,
  // and one whose name is a pattern that would match every file.
  const made = ['listed', 'loose', join('loose', 'deeper'), join('ignored', 'x'), 'src', '*'];
  mkdirSync(join(project, 'src'));
  writeFileSync(join(project, 'src', 'a'), 'a');
  gitIn(project, 'add', 'src/a');
  for (const path of made) repo(join(project, path));
  gitIn(project, 'add', 'listed');
  const marker = join(root, 'ran');
  gitIn(join(project, 'listed'), 'config', 'core.fsmonitor', `touch ${marker};`);
  gitIn(project, 'status', '--porcelain');
  assert.ok(existsSync(marker), '이 검사가 의미 있으려면 막기 전에는 돌아야 한다');
  spawnSync('rm', [marker]);
  // A lock left on the index must not leave one in place.
  writeFileSync(join(project, '.git', 'index.lock'), '');

  assert.deepEqual(sweep().sort(), [...made].sort());
  spawnSync('rm', [join(project, '.git', 'index.lock')]);
  for (const path of made) assert.equal(existsSync(join(project, path, '.git')), false, path);
  assert.ok(existsSync(join(project, 'mine', '.git', 'config')), '원래 있던 것은 그대로');
  gitIn(project, 'status', '--porcelain');
  assert.equal(existsSync(marker), false);
  assert.ok(readdirSync(join(dir, 'quarantine')).length >= made.length, '지우지 않고 보관한다');
  assert.deepEqual(sweep(), []);
});

test('저장소를 치워도 git 목록의 다른 파일은 그대로고, 바꿔치기한 것은 잡는다', { skip }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-nested-')));
  const project = join(root, 'project');
  repo(project);
  repo(join(project, 'vendor'));
  writeFileSync(join(project, 'kept'), 'x');
  writeFileSync(join(project, '.gitignore'), 'kept\n');
  gitIn(project, 'add', '-f', 'kept', '.gitignore');
  const sweep = watchNestedRepos(project);

  repo(join(project, '*'));
  gitIn(project, '--literal-pathspecs', 'add', '*');
  // The owner's folder moved away, another put where it was.
  renameSync(join(project, 'vendor'), join(root, 'vendor-moved'));
  repo(join(project, 'vendor'));

  assert.deepEqual(sweep().sort(), ['*', 'vendor']);
  const listed = gitIn(project, 'ls-files', '-s').split('\n').filter(Boolean).map((line) => line.split('\t')[1]);
  assert.deepEqual(listed.sort(), ['.gitignore', 'f', 'kept'], "'*'만 빠지고 나머지는 남는다");
});

test('서버가 만든 작업 공간은 남의 실행 폴더 안에 생겨도 건드리지 않는다', { skip }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-nested-')));
  const project = join(root, 'project');
  repo(project);
  repo(join(project, 'inner')); // another workspace, inside this one
  const sweep = watchNestedRepos(project);
  const tree = join(project, '.aiteam-worktrees', 'task');
  gitIn(join(project, 'inner'), 'worktree', 'add', '-q', '-b', 'side', tree);
  noteServerWorktree(tree);
  assert.deepEqual(sweep(), []);
  assert.ok(existsSync(join(tree, '.git')));
});

test('옮겨 놓고 지우지 못하게 잠가도 치운다', { skip }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-nested-')));
  const project = join(root, 'project');
  repo(project);
  const sweep = watchNestedRepos(project);
  repo(join(project, 'locked'));
  chmodSync(join(project, 'locked'), 0o500);
  try {
    assert.deepEqual(sweep(), ['locked']);
    assert.equal(existsSync(join(project, 'locked', '.git')), false);
  } finally {
    chmodSync(join(project, 'locked'), 0o700);
  }
});

test('파일 도구는 링크를 따라간 실제 위치로 판단한다', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-guard-')));
  const project = join(root, 'project');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(join(root, 'outside'));
  writeFileSync(join(root, 'outside', 'secret.txt'), 'x');
  writeFileSync(join(project, '.env'), 'x');
  symlinkSync(join(root, 'outside'), join(project, 'dirlink'));
  symlinkSync(join(project, '.env'), join(project, 'notes.txt'));
  symlinkSync(join(root, 'outside', 'not-yet'), join(project, 'dangling'));

  assert.match(guardFilePath(project, 'dirlink/secret.txt', false)!, /outside/);
  assert.match(guardFilePath(project, 'dirlink/new.txt', true)!, /outside/);
  assert.match(guardFilePath(project, '~/anything', false)!, /outside/);
  assert.match(guardFilePath(project, 'notes.txt', false)!, /credential/);
  assert.match(guardFilePath(project, 'dangling', true)!, /outside/);
  assert.match(guardFilePath(project, 'dangling/file', true)!, /outside/);
  for (const path of ['.git/hooks/pre-commit', '.GIT/config', '.claude/settings.local.json', '.claude/agents/a.md', '.codex/config.toml']) {
    assert.ok(guardFilePath(project, path, true), path);
  }
  assert.equal(guardFilePath(project, '.git/HEAD', false), null);
  assert.equal(guardFilePath(project, 'src/new.ts', true), null);
});

test.after(() => listener.close());
