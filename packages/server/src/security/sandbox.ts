import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { withoutServerSecrets } from './secret-env.js';

/**
 * The macOS sandbox (Seatbelt) around everything that runs a project's code: an
 * agent's shell commands and the server's own setup, test and preview commands.
 *
 * That code runs as the owner. Without this it can read `.env` and every other
 * credential in the home folder, rewrite files that run later (shell startup
 * files, git hooks, this server), and drive this server's API.
 *
 * Inside: the project folder and the developer tools work; the rest of the home
 * folder and of the temp folders cannot be read, only the project and its own
 * temp and cache folders can be written, and the server's own port cannot be
 * reached.
 *
 * git runs what a folder's config names (filters, hooks, helpers), and an agent
 * can plant such a config, so every git that looks at a project folder runs in
 * here too: the server's (git/exec.ts) and Claude Code's and Codex's own.
 *
 * `AITEAM_SANDBOX=off` turns it off (a project that needs Docker, say).
 */
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** Set inside the sandbox: a second one cannot be started there, and the first still holds. */
const INSIDE = 'AITEAM_SANDBOXED';

export function sandboxEnabled(): boolean {
  return (
    process.platform === 'darwin' &&
    process.env.AITEAM_SANDBOX !== 'off' &&
    !process.env[INSIDE] &&
    existsSync(SANDBOX_EXEC)
  );
}

/** The real path, or for a path that does not exist yet, under its real parent. A dangling link is followed too. */
export function realPath(path: string): string {
  return follow(path, 0);
}

function follow(path: string, hops: number): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    if (parent === path) return path;
    const folder = follow(parent, hops);
    const here = join(folder, basename(path));
    try {
      if (hops < 20 && lstatSync(here).isSymbolicLink()) return follow(resolve(folder, readlinkSync(here)), hops + 1);
    } catch {
      /* does not exist */
    }
    return here;
  }
}

/** `path` with its folder resolved and its own name as it is: a link put there is never followed. */
const inPlace = (path: string) => join(realPath(dirname(path)), basename(path));

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** True when `path` is `root` or lies under it. */
export function isUnder(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith(sep));
}

/** The folder task work trees are made in (orchestrator/worktree.ts). */
const WORKTREES = '.aiteam-worktrees';

/**
 * True when the way to `path` goes through a link sandboxed code could have
 * made: one inside a repository, or standing in for a task's work tree.
 */
function viaPlantedLink(path: string, home: string): boolean {
  for (let at = resolve(path); dirname(at) !== at; at = dirname(at)) {
    try {
      if (!lstatSync(at).isSymbolicLink()) continue;
    } catch {
      continue;
    }
    if (basename(at) === WORKTREES || basename(dirname(at)) === WORKTREES) return true;
    for (let dir = dirname(at); dirname(dir) !== dir && !isUnder(dir, home); dir = dirname(dir)) {
      if (existsSync(join(dir, '.git'))) return true;
    }
  }
  return false;
}

/** The server package's own folder, and the repository it sits in. */
const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const appRoot = resolve(serverRoot, '..', '..');

/** Under the home folder: what developer tools read. Everything else there is unreadable. */
const HOME_READ = [
  '.local/share/nodejs',
  '.local/share/pnpm',
  '.local/share/fnm',
  '.local/bin',
  '.nvm',
  '.volta',
  '.fnm',
  '.asdf',
  '.pyenv',
  '.rbenv',
  '.rustup',
  '.sdkman',
  '.gem',
  'Library/Java/JavaVirtualMachines',
  '.config/git',
  '.config/husky',
  '.huskyrc',
  '.config/yarn',
  '.gitconfig',
  '.gitignore',
  '.gitignore_global',
  // Read only: programs installed here are run by the owner's own tools.
  '.cache',
  '.cargo',
  '.deno',
  '.bun',
  '.yarn',
  'go',
  'Library/pnpm',
  'Library/Caches/ms-playwright',
  'Library/Caches/electron',
  'Library/Caches/Cypress',
  'Library/Caches/typescript',
  'Library/Caches/deno',
  '.zshenv',
  '.zprofile',
  '.zshrc',
  '.zlogin',
  '.profile',
  '.bash_profile',
  '.bashrc',
];

/**
 * Package managers' caches and stores, moved into a cache of this project's own:
 * what sits in one is built and run later, so the team writes none of the
 * owner's, and none of another project's.
 */
const CACHE_ENV: Record<string, string> = {
  npm_config_cache: 'npm',
  npm_config_devdir: 'node-gyp',
  // pnpm 11 and older pnpm read different names.
  pnpm_config_store_dir: 'pnpm-store',
  npm_config_store_dir: 'pnpm-store',
  pnpm_config_cache_dir: 'pnpm-cache',
  XDG_CACHE_HOME: 'xdg',
  PIP_CACHE_DIR: 'pip',
  UV_CACHE_DIR: 'uv',
  POETRY_CACHE_DIR: 'poetry',
  YARN_CACHE_FOLDER: 'yarn',
  YARN_GLOBAL_FOLDER: 'yarn-global',
  BUN_INSTALL_CACHE_DIR: 'bun',
  CARGO_HOME: 'cargo',
  GRADLE_USER_HOME: 'gradle',
  GOPATH: 'go',
  GOCACHE: 'go-build',
  CLANG_MODULE_CACHE_PATH: 'clang',
  GEM_SPEC_CACHE: 'gem-specs',
};

const hash = (text: string, length: number) => createHash('sha256').update(text).digest('hex').slice(0, length);

/**
 * A folder of the sandbox's own. A link or file found in its place is removed,
 * never followed. The path is not resolved: socket paths have a small limit.
 */
function ownFolder(parent: string, name: string): string {
  mkdirSync(parent, { recursive: true });
  const path = join(parent, name);
  try {
    if (!lstatSync(path).isDirectory()) unlinkSync(path);
  } catch {
    /* not there yet */
  }
  return path;
}

/** The cache of one project (its work trees share it). AITEAM_CACHE_DIR moves them all, as the tests do. */
export function sandboxCacheDir(project: string): string {
  const root = process.env.AITEAM_CACHE_DIR || join(homedir(), 'Library', 'Caches', 'aiteam-sandbox');
  return ownFolder(root, hash(project, 16));
}

let installedJava: string | undefined;

/** Where the installed JDK is: macOS' own lookup for it does not work inside the sandbox. */
function javaHome(): string {
  if (installedJava === undefined) {
    try {
      installedJava = execFileSync('/usr/libexec/java_home', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      installedJava = '';
    }
  }
  return installedJava;
}

function cacheEnv(cache: string, tmp: string, env: NodeJS.ProcessEnv): Record<string, string> {
  const java = env.JAVA_HOME || javaHome();
  return {
    ...(java ? { JAVA_HOME: java } : {}),
    ...Object.fromEntries(Object.entries(CACHE_ENV).map(([name, sub]) => [name, join(cache, sub)])),
    // Maven takes its repository as an option, and Java ignores TMPDIR.
    MAVEN_OPTS: `${env.MAVEN_OPTS ?? ''} -Dmaven.repo.local=${join(cache, 'm2')}`.trim(),
    JAVA_TOOL_OPTIONS: `${env.JAVA_TOOL_OPTIONS ?? ''} -Djava.io.tmpdir=${tmp}`.trim(),
  };
}

/** Never readable or writable, even when a project folder contains them. */
const HOME_SECRETS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  '.claude',
  '.claude.json',
  '.codex',
  '.config/gh',
  '.config/gcloud',
  '.netrc',
  '.npmrc',
  '.git-credentials',
  '.config/git/credentials',
  '.supabase',
  '.vercel',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.gradle/gradle.properties',
  '.m2/settings.xml',
  '.gem/credentials',
  '.cache/huggingface/token',
  'Library/Keychains',
  'Library/Application Support',
  'Library/Cookies',
];

export interface ProjectPaths {
  /** The folder the work happens in: the repository root when there is one. */
  roots: string[];
  /** git's own folders — a linked worktree's live outside the checkout. */
  gitDirs: string[];
  /** Folders git runs hooks from, `core.hooksPath` included. */
  hookDirs: string[];
  /** What names the project: its work trees share it. */
  project: string;
}

/** True when a git folder outside the project names this checkout as its own. */
function namesCheckout(gitDir: string, root: string): boolean {
  try {
    // A linked worktree: its git folder records where the checkout's `.git` file is.
    return realPath(resolve(gitDir, readFileSync(join(gitDir, 'gitdir'), 'utf8').trim())) === join(root, '.git');
  } catch {
    /* not a linked worktree */
  }
  try {
    // A submodule: its git folder names the checkout as its work tree.
    const tree = execFileSync('git', ['config', '-f', join(gitDir, 'config'), '--get', 'core.worktree'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return realPath(resolve(gitDir, tree)) === root;
  } catch {
    return false;
  }
}

/** git's view of a folder. Reads only; runs no hook and no monitor. */
export function projectPaths(cwd: string): ProjectPaths {
  const folder = realPath(cwd);
  const home = realPath(homedir());
  const plain: ProjectPaths = { roots: [folder], gitDirs: [], hookDirs: [], project: folder };
  // Home or above, or reached through a link the team could have planted: nothing is granted.
  if (isUnder(folder, home) || viaPlantedLink(cwd, home)) return { ...plain, roots: [] };
  try {
    const [top, gitDir, commonDir, hooks] = execFileSync(
      'git',
      [
        '-c',
        'core.fsmonitor=false',
        'rev-parse',
        '--path-format=absolute',
        '--show-toplevel',
        '--git-dir',
        '--git-common-dir',
        '--git-path',
        'hooks',
      ],
      { cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: withoutServerSecrets(process.env) },
    )
      .trim()
      .split('\n')
      .map((line) => realPath(line)) as [string, string, string, string];
    // The assistant and study sessions work in the server's data folder: the
    // repository around it (this app's own code) is not theirs to change.
    const data = realPath(dirname(resolve(config.dbPath)));
    if (isUnder(data, folder) && !isUnder(data, top)) return plain;
    // Everything git reports comes from files an agent can write (`.git`,
    // `commondir`, `core.worktree`), so none of it widens the sandbox unchecked:
    // the repository is the folder or one above it, holds a `.git`, and is not
    // the home folder (dotfiles) or above.
    const root = isUnder(top, folder) && !isUnder(top, home) && existsSync(join(top, '.git')) ? top : folder;
    const roots = [...new Set([folder, root])];
    const inProject = (path: string) => roots.some((each) => isUnder(each, path));
    const inside = inProject(gitDir);
    const own = inside || namesCheckout(gitDir, root);
    // A git folder's shared half outside the project: only a linked worktree's main repository.
    const shared =
      inProject(commonDir) ||
      (!inside &&
        own &&
        (commonDir === gitDir ||
          (basename(dirname(gitDir)) === 'worktrees' && commonDir === dirname(dirname(gitDir)))));
    return {
      roots,
      gitDirs: [...new Set([...(own ? [gitDir] : []), ...(shared ? [commonDir] : [])])],
      hookDirs: [...new Set([hooks, join(commonDir, 'hooks'), join(gitDir, 'hooks')])],
      project: shared ? commonDir : own ? gitDir : root,
    };
  } catch {
    return plain;
  }
}

/** Install folders of the tools on PATH that live under the home folder. */
function pathToolDirs(home: string, writable: string[]): string[] {
  const dirs: string[] = [];
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    if (!entry) continue;
    // A folder the sandbox writes is readable already, and must not lead elsewhere.
    if (writable.some((each) => isUnder(each, resolve(entry)))) continue;
    const dir = realPath(entry);
    if (!isUnder(home, dir) || dir === home) continue;
    dirs.push(dir);
    const parent = dirname(dir);
    const broad = [home, join(home, '.local'), join(home, 'Library'), join(home, '.config')];
    if (basename(dir) === 'bin' && !broad.includes(parent)) dirs.push(parent);
  }
  return dirs;
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The server's own secrets: its `.env` files, database and database copies, and
 * the folder of the agent shell script. Not the whole data folder — the
 * assistant and study sessions work inside it.
 */
export function serverSecretPaths(): { folders: string[]; patterns: string[]; envExample: string } {
  const db = realPath(resolve(config.dbPath));
  const root = realPath(appRoot);
  return {
    folders: ['backups', 'sandbox'].map((name) => join(dirname(db), name)),
    patterns: [`^${escapeRegex(root)}/(.*/)?\\.env(\\..*)?$`, `^${escapeRegex(db)}(-wal|-shm|-journal|\\.bak.*)?$`],
    envExample: join(root, '.env.example'),
  };
}

/** True for a path that holds the server's database or a copy of it. */
export function isServerData(path: string): boolean {
  const { folders, patterns } = serverSecretPaths();
  return folders.some((folder) => isUnder(folder, path)) || new RegExp(patterns[1]!, 'i').test(path);
}

/**
 * Tools search the folders above a project for these (node, pytest, cargo, go);
 * one that exists and cannot be read stops them.
 */
const PARENT_CONFIGS = [
  'package.json', 'tsconfig.json', 'jsconfig.json', 'pnpm-workspace.yaml', '.editorconfig', '.nvmrc',
  '.node-version', '.tool-versions', '.python-version', 'pyproject.toml', 'pytest.ini', 'tox.ini',
  'setup.cfg', 'conftest.py', 'Cargo.toml', 'go.mod', 'go.work', 'Gemfile',
];

/** Read rules for those files, and `node_modules`, in the folders above `root` inside the home folder. */
function parentConfigReads(home: string, root: string): string[] {
  const filters: string[] = [];
  for (let dir = dirname(root); isUnder(home, dir); dir = dirname(dir)) {
    filters.push(...PARENT_CONFIGS.map((name) => `(literal ${lit(join(dir, name))})`), subpath(join(dir, 'node_modules')));
    if (dir === home) break;
  }
  return filters;
}

/** `path` and every folder above it up to the writable folder it sits in. */
function withParents(writable: string[], path: string): string[] {
  return writable
    .filter((root) => isUnder(root, path))
    .flatMap((root) => {
      const out = [path];
      for (let dir = path; dir !== root; dir = dirname(dir)) out.push(dirname(dir));
      return out;
    });
}

/** Everything under `dir` that is neither inside an allowed path nor on the way to one. */
function everythingBut(dir: string, allowed: string[]): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const path = join(dir, name);
    const real = realPath(path);
    if (allowed.some((ok) => isUnder(ok, real))) return [];
    if (allowed.some((ok) => isUnder(real, ok))) return real === path ? everythingBut(path, allowed) : [];
    return [path];
  });
}

/**
 * Where sandboxed work in `cwd` keeps temp files and may open unix sockets. The
 * system's temp folders hold what the owner's programs, this server included,
 * read back and run (compiled code, scripts), so they are closed to it. One per
 * project; the name is short because socket paths have a small limit.
 */
export function sandboxTmpDir(cwd: string): string {
  const dir = ownFolder(tmpdir(), `ai-${hash(realPath(cwd), 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

let darwinTmp: string | undefined;

/** macOS' own temp folder of this user, whatever TMPDIR says (`mktemp` ignores TMPDIR). */
function userTmpDir(): string {
  if (darwinTmp === undefined) {
    try {
      darwinTmp = realPath(execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim());
    } catch {
      darwinTmp = realPath(tmpdir());
    }
  }
  return darwinTmp;
}

/** The user's own temp folders and the per-user cache beside them: closed to the sandbox. */
function userTmpDirs(): string[] {
  const dir = userTmpDir();
  const cache = basename(dir) === 'T' ? [join(dirname(dir), 'C')] : [];
  return [...new Set([dir, realPath(tmpdir()), ...cache])];
}

const GIT_SHIM = `#!/bin/sh
# Written by the aiteam server. Claude Code and Codex run git on the project folder
# themselves; through this, what the folder's config names runs inside the sandbox.
here=\${0%/*}
PATH=$(printf %s "$PATH" | tr : '\\n' | grep -vxF "$here" | paste -s -d : -)
export PATH
[ -n "$AITEAM_SANDBOXED" ] && exec git "$@"
# Inside a sandbox already (Codex's own, say): a second cannot start, and the first holds.
/usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null || exec git "$@"
[ -n "$AITEAM_SANDBOX_PROFILE" ] || { echo 'aiteam: sandbox profile missing, git not run' >&2; exit 126; }
export TMPDIR="$AITEAM_SANDBOX_TMPDIR" AITEAM_SANDBOXED=1
exec ${SANDBOX_EXEC} -p "$AITEAM_SANDBOX_PROFILE" git "$@"
`;

/** A script the server writes beside its database; rewritten whenever it differs. */
function script(folder: string, name: string, body: string): string {
  const dir = join(dirname(resolve(config.dbPath)), folder);
  const path = join(dir, name);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(path) || readFileSync(path, 'utf8') !== body) writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

/** The folder put first on an agent engine's PATH: sandboxed work may read it, never write it. */
const gitShimDir = () => join(dirname(resolve(config.dbPath)), 'shim');

/**
 * For Codex, which starts its own sandbox (one cannot be started inside
 * another): a permission profile saying the same about files. Its profiles
 * cannot close a folder and open parts of the home folder, so what is closed is
 * listed instead. Codex keeps the network off and git's own files read-only itself.
 */
export function codexPermissions(cwd: string, readOnly: boolean): string[] {
  if (!sandboxEnabled()) return [];
  const home = realPath(homedir());
  const { roots, gitDirs, project } = projectPaths(cwd);
  const tmp = sandboxTmpDir(cwd);
  const cache = inPlace(sandboxCacheDir(project));
  mkdirSync(cache, { recursive: true });
  const shim = gitShimDir();
  const allowed = [
    ...roots, ...gitDirs, ...HOME_READ.map((name) => join(home, name)),
    ...pathToolDirs(home, [...roots, ...gitDirs, tmp, cache]), tmp, cache, realPath(shim),
  ];
  const own = serverSecretPaths();
  const ownFiles = [...new Set([realPath(appRoot), realPath(serverRoot), dirname(realPath(resolve(config.dbPath)))])]
    .flatMap((dir) => everythingBut(dir, []))
    .filter((path) => path !== own.envExample && own.patterns.some((pattern) => new RegExp(pattern, 'i').test(path)));
  // The temp folders and other disks are closed whole: what is opened inside one is named below.
  const closed = [
    ...everythingBut(home, allowed), ...HOME_SECRETS.map((name) => join(home, name)), ...own.folders, ...ownFiles,
    ...userTmpDirs(), '/private/tmp', '/private/var/tmp', '/Volumes',
  ];
  const access = readOnly ? 'read' : 'write';
  const entries = [
    `":root"="read"`,
    `":project_roots"={"."="${access}"}`,
    // Run later by the owner's Claude Code or Codex.
    ...roots.flatMap((root) => ['.claude', '.codex'].map((name) => `${lit(join(root, name))}="read"`)),
    `${lit(inPlace(tmp))}="${access}"`,
    `${lit(cache)}="${access}"`,
    `${lit(realPath(shim))}="read"`,
    ...[...new Set(closed)].filter(existsSync).map((path) => `${lit(path)}="none"`),
  ];
  const env = Object.entries({ ...cacheEnv(cache, tmp, process.env), TMPDIR: tmp, TMPPREFIX: join(tmp, 'zsh') });
  return [
    'default_permissions="aiteam"',
    `permissions.aiteam.filesystem={${entries.join(',')}}`,
    `shell_environment_policy.set={${env.map(([name, value]) => `${name}=${lit(value)}`).join(',')}}`,
  ];
}

const lit = (path: string) => JSON.stringify(path);
const subpath = (path: string) => `(subpath ${lit(path)})`;
// A regex literal takes its backslashes as written, so it is not quoted like a path.
const regex = (source: string) => `(regex #"${source.replace(/"/g, '\\"')}")`;
const list = (rule: string, filters: string[]) => (filters.length ? `(${rule} ${filters.join(' ')})` : '');
// Contents, not names: path lookups must keep working. Every read rule below
// names these two, because a rule naming them beats one that says `file-read*`.
const READ = 'file-read-data file-read-xattr';

const MACH_SERVICES = [
  'com.apple.audio.systemsoundserver',
  'com.apple.distributed_notifications@Uv3',
  'com.apple.FontObjectsServer',
  'com.apple.fonts',
  'com.apple.logd',
  'com.apple.lsd.mapdb',
  'com.apple.PowerManagement.control',
  'com.apple.system.logger',
  'com.apple.system.notification_center',
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.system.opendirectoryd.membership',
  'com.apple.bsd.dirhelper',
  'com.apple.trustd.agent',
  'com.apple.SystemConfiguration.configd',
];
// Left out on purpose: securityd (the keychain), launch services and Apple
// events (both can start programs outside the sandbox).

const SYSCTL_NAMES = [
  'hw.activecpu', 'hw.busfrequency_compat', 'hw.byteorder', 'hw.cacheconfig', 'hw.cachelinesize_compat',
  'hw.cpufamily', 'hw.cpufrequency', 'hw.cpufrequency_compat', 'hw.cputype', 'hw.l1dcachesize_compat',
  'hw.l1icachesize_compat', 'hw.l2cachesize_compat', 'hw.l3cachesize_compat', 'hw.logicalcpu',
  'hw.logicalcpu_max', 'hw.machine', 'hw.memsize', 'hw.ncpu', 'hw.nperflevels', 'hw.packages',
  'hw.pagesize_compat', 'hw.pagesize', 'hw.physicalcpu', 'hw.physicalcpu_max', 'hw.tbfrequency_compat',
  'hw.vectorunit', 'kern.argmax', 'kern.bootargs', 'kern.hostname', 'kern.maxfiles', 'kern.maxfilesperproc',
  'kern.maxproc', 'kern.ngroups', 'kern.osproductversion', 'kern.osrelease', 'kern.ostype',
  'kern.osvariant_status', 'kern.osversion', 'kern.secure_kernel', 'kern.tcsm_available', 'kern.tcsm_enable',
  'kern.usrstack64', 'kern.version', 'kern.willshutdown', 'machdep.cpu.brand_string',
  'machdep.ptrauth_enabled', 'security.mac.lockdown_mode_state', 'sysctl.proc_cputype', 'vm.loadavg',
];
const SYSCTL_PREFIXES = [
  'hw.optional.arm', 'hw.perflevel', 'kern.proc.all', 'kern.proc.pgrp.', 'kern.proc.pid.', 'machdep.cpu.',
  'net.routetable.',
];

export interface SandboxOptions {
  /** Read even though it sits under a closed folder. */
  alsoRead?: string[];
  /** Written as well as read: a worktree the server is adding or removing. */
  alsoWrite?: string[];
  /** The server's own `git worktree` command, which adds and removes other work trees' settings. */
  manageWorktrees?: boolean;
}

/**
 * The folders whose settings git reads for this repository's submodules and
 * other work trees. None may be moved: another could be put in its place.
 */
function settingsFolders(roots: string[], gitDirs: string[], worktreesToo: boolean): string[] {
  const names = (dir: string) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  const modules = (dir: string, depth: number): string[] =>
    names(dir).flatMap((name) => {
      const path = join(dir, name);
      if (isFile(join(path, 'config'))) return [path, ...modules(join(path, 'modules'), depth + 1)];
      return depth < 4 ? modules(path, depth + 1) : [];
    });
  // A submodule's checkout, as `.gitmodules` lists it.
  const checkouts = (root: string): string[] => {
    try {
      return [...readFileSync(join(root, '.gitmodules'), 'utf8').matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)]
        .map((match) => join(root, match[1]!))
        .filter((path) => path !== root && isUnder(root, path))
        .slice(0, 200);
    } catch {
      return [];
    }
  };
  return [
    ...gitDirs.flatMap((gitDir) => [
      ...modules(join(gitDir, 'modules'), 0),
      ...(worktreesToo ? names(join(gitDir, 'worktrees')).map((name) => join(gitDir, 'worktrees', name)) : []),
    ]),
    ...roots.flatMap(checkouts),
  ];
}

/** Every `.git` inside `root`, its own apart, as paths from it. */
export function gitEntries(root: string): string[] {
  let found: string;
  try {
    found = execFileSync('/usr/bin/find', [root, '-iname', '.git', '-prune', '-print0'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
    });
  } catch (err) {
    // A folder it cannot open: the rest is still listed.
    found = String((err as { stdout?: unknown }).stdout ?? '');
  }
  return found
    .split('\0')
    .filter(Boolean)
    .map((path) => relative(root, path))
    .filter((path) => path.includes(sep));
}

/** The profile for work in `cwd`, with the temp and cache folders it opens. */
function confinement(cwd: string, options: SandboxOptions): { profile: string; tmp: string; cache: string } {
  const home = realPath(homedir());
  const inHome = (names: string[]) => names.map((name) => join(home, name));
  const { roots, gitDirs, hookDirs, project } = projectPaths(cwd);
  const shortTmp = sandboxTmpDir(cwd);
  const tmp = inPlace(shortTmp);
  // There before the rules are: sandboxed code cannot then make it a link.
  const cache = inPlace(sandboxCacheDir(project));
  mkdirSync(cache, { recursive: true });
  const socketDirs = [...roots, tmp];
  const added = (options.alsoWrite ?? []).filter((path) => !viaPlantedLink(path, home)).map(inPlace);
  const writable = [...roots, ...gitDirs, cache, tmp, ...added];
  const readable = [...writable, ...inHome(HOME_READ), ...pathToolDirs(home, writable), realPath(gitShimDir())];
  // The temp folders hold what the owner's programs, this server included, read back and run.
  const temp = [...userTmpDirs(), '/private/tmp', '/private/var/tmp'];
  // What `mktemp` makes whatever TMPDIR says, and the file Claude Code reads each
  // command's folder back from.
  const mktemp = [...new Set([userTmpDir(), realPath(tmpdir())])].map((dir) =>
    regex(`^${escapeRegex(dir)}/tmp\\.[A-Za-z0-9]+(/|$)`),
  );
  const commandFolder = regex('^/private/tmp/claude-[0-9a-f]+-cwd$');
  const server = serverSecretPaths();
  const secrets = [...inHome(HOME_SECRETS), ...server.folders];
  // Renaming a folder that holds a protected file would move the file out from
  // under its rule, and a folder swapped for a link would open what it points at
  // to the next command: these stay where they are.
  const held = [
    ...roots, ...gitDirs, ...hookDirs, tmp, cache, ...secrets, join(realPath(serverRoot), '.env'),
    ...settingsFolders(roots, gitDirs, !options.manageWorktrees),
  ];
  const unmovable = [...new Set(held.flatMap((path) => withParents(writable, path)))];
  // Run later by the owner's Claude Code or Codex. Installed packages ship their own, which nothing opens.
  const assistantDirs = roots.flatMap((root) =>
    ['.claude', '.codex'].flatMap((name) => [join(root, name), realPath(join(root, name))]),
  );
  const assistant = roots.map((root) => `^${escapeRegex(root)}/(.*/)?\\.(claude|codex)(/|$)`);
  const packaged = roots.map((root) => `^${escapeRegex(root)}/(.*/)?node_modules/(.*/)?\\.(claude|codex)(/|$)`);
  // A repository inside the folder: the owner's git runs its settings too, so
  // none of it is written here.
  const nested = roots.map((root) => `^${escapeRegex(root)}/.+/\\.git(/|$)`);
  // What a git folder keeps for submodules and other work trees.
  const others = gitDirs.flatMap((dir) => [
    `^${escapeRegex(dir)}/modules/(.*/)?(config(\\.worktree)?|commondir|hooks(/.*)?)$`,
    ...(options.manageWorktrees ? [] : [`^${escapeRegex(dir)}/worktrees/[^/]+/(commondir|config\\.worktree)$`]),
  ]);

  const profile = [
    '(version 1)',
    '(deny default (with message "aiteam-sandbox"))',
    '(allow process-exec)',
    '(allow process-fork)',
    // The explicit deny is needed: the default alone still lets the sysctl that
    // returns another process's environment through, login token and all.
    '(deny process-info*)',
    '(allow process-info* (target same-sandbox))',
    "(if (defined? 'process-info-listpids) (allow process-info-listpids))",
    '(allow signal (target same-sandbox))',
    '(allow mach-priv-task-port (target same-sandbox))',
    '(allow user-preference-read)',
    list('allow mach-lookup', MACH_SERVICES.map((name) => `(global-name ${lit(name)})`)),
    '(allow ipc-posix-shm)',
    '(allow ipc-posix-sem)',
    '(allow iokit-get-properties)',
    '(allow distributed-notification-post)',
    list('allow sysctl-read', [
      ...SYSCTL_NAMES.map((name) => `(sysctl-name ${lit(name)})`),
      ...SYSCTL_PREFIXES.map((name) => `(sysctl-name-prefix ${lit(name)})`),
    ]),
    '(allow sysctl-write (sysctl-name "kern.tcsm_enable"))',
    '(allow pseudo-tty)',
    '(allow file-ioctl (regex #"^/dev/tty") (literal "/dev/ptmx") (literal "/dev/null") (literal "/dev/dtracehelper"))',

    // Network: open (package installs, tests that listen locally), except this server's own port
    // and unix sockets outside the project (ssh agent, Docker, tmux, editor control sockets).
    '(allow network*)',
    '(allow system-socket)',
    `(deny network-outbound (remote ip "*:${config.port}"))`,
    // `pnpm dev`: the dashboard's dev server passes requests on to this API.
    process.env.AITEAM_DEV_WEB ? `(deny network-outbound (remote ip "*:${config.webPort}"))` : '',
    '(deny network-outbound (remote unix-socket (path-regex #"^/")))',
    list('allow network-outbound', [
      ...socketDirs.map((dir) => `(remote unix-socket ${subpath(dir)})`),
      '(remote unix-socket (literal "/private/var/run/mDNSResponder"))',
    ]),

    // Files: the system is readable; of other users, other disks, the home folder
    // and the temp folders only the list.
    '(allow file-read*)',
    `(deny ${READ} (subpath "/Users") (subpath "/Volumes") ${temp.map(subpath).join(' ')})`,
    list(`allow ${READ}`, [
      ...readable.map(subpath),
      ...roots.flatMap((root) => parentConfigReads(home, root)),
      ...mktemp,
      // Read only: the developer-tool lookup cache the system's `git` and `python3` use.
      regex(`^${escapeRegex(userTmpDir())}/xcrun_db`),
    ]),
    list('allow file-write*', [...writable.map(subpath), ...mktemp]),
    '(allow file-write* (literal "/dev/null") (literal "/dev/ptmx") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/"))',
    `(allow ${READ} file-write* ${commandFolder})`,

    // Last word: files git or the owner's tools run later, and every credential.
    list('deny file-write*', [...assistant.map(regex), ...[...new Set(assistantDirs)].map(subpath)]),
    list('allow file-write*', packaged.map(regex)),
    list('deny file-write*', [
      ...hookDirs.map(subpath),
      // `commondir` would point git at another config altogether.
      ...gitDirs.flatMap((dir) => ['config', 'config.worktree', 'commondir'].map((name) => `(literal ${lit(join(dir, name))})`)),
      // In a linked worktree `.git` is a file naming the git folder.
      ...roots.map((root) => join(root, '.git')).filter(isFile).map((path) => `(literal ${lit(path)})`),
      ...[...nested, ...others].map(regex),
      subpath(realPath(gitShimDir())),
    ]),
    // A work tree being added or removed has its own `.git` file, wherever it sits.
    list('allow file-write*', added.map(subpath)),
    list('deny file-write-unlink', unmovable.map((path) => `(literal ${lit(path)})`)),
    list('allow file-write-unlink', added.map(subpath)),
    list(`deny ${READ} file-write*`, secrets.map(subpath)),
    ...server.patterns.map((pattern) => `(deny ${READ} file-write* ${regex(pattern)})`),
    `(allow ${READ} (literal ${lit(server.envExample)}))`,
    list(`allow ${READ}`, (options.alsoRead ?? []).map((path) => realPath(path)).map(subpath)),
  ]
    .filter(Boolean)
    .join('\n');
  return { profile, tmp: shortTmp, cache };
}

/** The Seatbelt profile for work in `cwd`. Later rules win, so the order above matters. */
export function sandboxProfile(cwd: string, options: SandboxOptions = {}): string {
  return confinement(cwd, options).profile;
}

const withoutOwnerSecrets = (env: NodeJS.ProcessEnv) => {
  const clean = withoutServerSecrets(env);
  delete clean.SSH_AUTH_SOCK;
  return clean;
};

const insideEnv = (env: NodeJS.ProcessEnv, tmp: string, cache: string): NodeJS.ProcessEnv => ({
  ...env,
  ...cacheEnv(cache, tmp, env),
  TMPDIR: tmp,
  TMPPREFIX: join(tmp, 'zsh'),
  [INSIDE]: '1',
});

/** Environment for a sandboxed process: no server secrets, no ssh agent, its own temp and caches. */
export function sandboxEnv(cwd: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = withoutOwnerSecrets(env);
  if (!sandboxEnabled()) return clean;
  return insideEnv(clean, sandboxTmpDir(cwd), sandboxCacheDir(projectPaths(cwd).project));
}

/** `file args...` as it should be started for work in `cwd`, and `env` to start it with. */
export function sandboxed(
  cwd: string,
  file: string,
  args: string[],
  options: SandboxOptions = {},
): { file: string; args: string[]; env: (base: NodeJS.ProcessEnv) => NodeJS.ProcessEnv } {
  if (!sandboxEnabled()) return { file, args, env: withoutOwnerSecrets };
  const { profile, tmp, cache } = confinement(cwd, options);
  return {
    file: SANDBOX_EXEC,
    args: ['-p', profile, file, ...args],
    env: (base) => insideEnv(withoutOwnerSecrets(base), tmp, cache),
  };
}

/**
 * The agent's Bash tool cannot be handed a profile, but Claude Code runs every
 * command through `CLAUDE_CODE_SHELL_PREFIX` — this script. The profile travels
 * in the environment the server gives Claude Code; a missing one stops the command.
 */
const SHELL_WRAPPER = `#!/bin/sh
# Written by the aiteam server. Runs an agent's shell command inside the sandbox.
if [ -z "$AITEAM_SANDBOX_PROFILE" ]; then
  echo 'aiteam: sandbox profile missing, command not run' >&2
  exit 126
fi
unset SSH_AUTH_SOCK CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN OPENAI_API_KEY
# Claude Code's own git runs no hooks; a command run in here may, the sandbox holds them.
unset GIT_CONFIG_COUNT
export TMPDIR="$AITEAM_SANDBOX_TMPDIR" TMPPREFIX="$AITEAM_SANDBOX_TMPDIR/zsh"
${Object.entries(CACHE_ENV).map(([name, sub]) => `export ${name}="$AITEAM_SANDBOX_CACHE/${sub}"`).join('\n')}
export MAVEN_OPTS="\${MAVEN_OPTS:-} -Dmaven.repo.local=$AITEAM_SANDBOX_CACHE/m2"
export JAVA_TOOL_OPTIONS="\${JAVA_TOOL_OPTIONS:-} -Djava.io.tmpdir=$AITEAM_SANDBOX_TMPDIR"
[ -z "$JAVA_HOME" ] && [ -n "$AITEAM_SANDBOX_JAVA_HOME" ] && export JAVA_HOME="$AITEAM_SANDBOX_JAVA_HOME"
export AITEAM_SANDBOXED=1
shell="\${SHELL:-/bin/zsh}"
exec ${SANDBOX_EXEC} -p "$AITEAM_SANDBOX_PROFILE" "$shell" -c "$1"
`;

/**
 * Environment that makes the git an agent engine runs by itself go through the
 * sandbox for `cwd`. `alsoRead` is for that engine's own files.
 */
export function engineGitEnv(cwd: string, env: NodeJS.ProcessEnv, alsoRead: string[] = []): NodeJS.ProcessEnv {
  if (!sandboxEnabled()) return {};
  const shim = dirname(script('shim', 'git', GIT_SHIM));
  const { profile, tmp, cache } = confinement(cwd, { alsoRead });
  return {
    PATH: [shim, env.PATH ?? ''].join(delimiter),
    AITEAM_SANDBOX_PROFILE: profile,
    AITEAM_SANDBOX_TMPDIR: tmp,
    AITEAM_SANDBOX_CACHE: cache,
    AITEAM_SANDBOX_JAVA_HOME: env.JAVA_HOME || javaHome(),
  };
}

/**
 * The environment for a Claude Code session working in `cwd`: git in that
 * session runs no hook or monitor from the folder, and it and the shell commands are sandboxed.
 */
export function agentEnv(cwd: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const at = Number(env.GIT_CONFIG_COUNT) || 0;
  const git: NodeJS.ProcessEnv = {
    GIT_CONFIG_COUNT: String(at + 2),
    [`GIT_CONFIG_KEY_${at}`]: 'core.hooksPath',
    [`GIT_CONFIG_VALUE_${at}`]: '/dev/null',
    [`GIT_CONFIG_KEY_${at + 1}`]: 'core.fsmonitor',
    [`GIT_CONFIG_VALUE_${at + 1}`]: 'false',
  };
  if (!sandboxEnabled()) return { ...env, ...git };
  const claudeDir = env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  return {
    ...env,
    ...git,
    CLAUDE_CODE_SHELL_PREFIX: script('sandbox', 'agent-shell.sh', SHELL_WRAPPER),
    // Claude Code sources a snapshot of the owner's shell before each command.
    ...engineGitEnv(cwd, env, [join(claudeDir, 'shell-snapshots')]),
  };
}
