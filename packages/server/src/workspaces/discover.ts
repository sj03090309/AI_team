import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

export interface DiscoveredWorkspace {
  path: string;
  /** Folder name, shown as the human label. */
  name: string;
  /** Path relative to home ("~/projects/app") for a compact secondary line. */
  display: string;
  /** Epoch ms of the last commit, used to sort actively-worked repos first. */
  lastActivity: number;
}

/**
 * Where people actually keep code. The home directory itself is included so
 * top-level project folders (the common macOS layout) are found, and a few
 * conventional subfolders are scanned one level deeper.
 */
const SCAN_ROOTS = [
  '',
  'Documents',
  'Desktop',
  'Developer',
  'Projects',
  'projects',
  'dev',
  'src',
  'repos',
  'code',
  'workspace',
  'IdeaProjects',
  'WebstormProjects',
  'PycharmProjects',
];

/** Never descend into these — huge, or not user code. */
const SKIP_DIRS = new Set([
  'node_modules', 'Library', 'Applications', 'Music', 'Movies', 'Pictures',
  'Downloads', 'Public', '.Trash', '.git', 'dist', 'build', 'out', 'target',
  'vendor', '.cache', '.venv', 'venv', '__pycache__', 'anaconda3', 'opt',
  'miniconda3', '.npm', '.pnpm-store', 'go', 'Postman', 'VirtualBox VMs',
]);

const MAX_DEPTH = 2;
const MAX_RESULTS = 60;
/** Discovery walks the disk; a short cache keeps repeated form loads cheap. */
const CACHE_TTL_MS = 30_000;

let cache: { at: number; value: DiscoveredWorkspace[] } | null = null;

function isGitRepo(dir: string): boolean {
  return existsSync(join(dir, '.git'));
}

/** mtime of .git is a good proxy for "when did I last work here". */
function lastActivityOf(dir: string): number {
  try {
    return statSync(join(dir, '.git')).mtimeMs;
  } catch {
    return 0;
  }
}

function walk(dir: string, depth: number, found: DiscoveredWorkspace[]): void {
  if (found.length >= MAX_RESULTS || depth > MAX_DEPTH) return;

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return; // unreadable (permissions, or a dead symlink) — just skip it
  }

  for (const entry of entries) {
    if (found.length >= MAX_RESULTS) return;
    if (entry.startsWith('.') || SKIP_DIRS.has(entry)) continue;

    const full = join(dir, entry);
    let isDir = false;
    try {
      isDir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;

    if (isGitRepo(full)) {
      // A repo is a leaf: don't descend into it looking for nested repos.
      found.push(toWorkspace(full));
      continue;
    }
    walk(full, depth + 1, found);
  }
}

/**
 * The folder's real path: macOS disks are case-insensitive by default, so
 * scanning both ~/Projects and ~/projects reached one repo under two spellings
 * (and a symlinked root does the same). The canonical spelling is what gets
 * deduplicated and stored, so a task's workspacePath compares equal to itself.
 */
function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

function toWorkspace(found: string): DiscoveredWorkspace {
  const path = canonical(found);
  const home = canonical(homedir());
  return {
    path,
    name: basename(path),
    display: path.startsWith(home) ? `~${path.slice(home.length)}` : path,
    lastActivity: lastActivityOf(path),
  };
}

/**
 * Finds git repositories under the user's home directory so the task form can
 * offer them as a pick-list instead of making the operator hunt for an
 * absolute path and type it by hand.
 */
export function discoverWorkspaces(): DiscoveredWorkspace[] {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;

  const home = homedir();
  const found: DiscoveredWorkspace[] = [];
  const seen = new Set<string>();

  for (const root of SCAN_ROOTS) {
    const dir = root ? join(home, root) : home;
    if (!existsSync(dir)) continue;
    const batch: DiscoveredWorkspace[] = [];
    // The home root is scanned shallowly (its children only); named
    // subfolders get one extra level for layouts like ~/dev/work/app.
    walk(dir, root ? MAX_DEPTH - 1 : MAX_DEPTH, batch);
    for (const ws of batch) {
      if (seen.has(ws.path)) continue;
      seen.add(ws.path);
      found.push(ws);
    }
  }

  found.sort((a, b) => b.lastActivity - a.lastActivity);
  cache = { at: Date.now(), value: found };
  return found;
}
