import { chmodSync, existsSync, lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Everything this tool remembers — the login token in .env, the task database
 * and its backups, photos attached to tasks, screen captures — was created
 * 644/755, readable by any other account on the same Mac. This tightens it once
 * at boot.
 *
 * Why only folders matter long-term: a 0o700 folder already stops other accounts
 * from opening anything inside it, including files created later (new DB
 * backups, new attachments, new captures). The per-file 0o600 below is just
 * belt-and-braces for what exists at boot; nothing re-applies it afterwards.
 *
 * process.umask is deliberately NOT touched: agent child processes inherit it,
 * and it would change the permissions of files they create in the owner's
 * projects.
 *
 * Symlinks are skipped (lstat) — chmod follows them, and a link planted in the
 * data folder must not change the mode of whatever it points at. Failures only
 * warn: a permissions problem must not stop the server from starting.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

export interface HardenPaths {
  envFile: string;
  dataDir: string;
  dbPath: string;
  /**
   * Whether the data folder itself may be made 0o700. False when DB_PATH points
   * somewhere shared (/tmp, the home folder): that folder is not ours to lock.
   * The database files inside are tightened either way.
   */
  lockDataDir?: boolean;
}

function tighten(path: string, mode: number, want: 'file' | 'dir'): void {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return;
    if (want === 'file' ? !st.isFile() : !st.isDirectory()) return;
    if ((st.mode & 0o777) !== mode) chmodSync(path, mode);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; // not there (no .env yet): nothing to protect
    console.warn(`[보안] 권한을 바꾸지 못했어요 (${path}): ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Folder → 0o700, every real file below it → 0o600, links untouched. */
function tightenTree(dir: string): void {
  if (!existsSync(dir)) return;
  tighten(dir, 0o700, 'dir');
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    console.warn(`[보안] 폴더를 읽지 못했어요 (${dir}): ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) tightenTree(p);
    else if (e.isFile()) tighten(p, 0o600, 'file');
  }
}

/** Pure: takes the paths, so tests can point it at a temp folder. */
export function hardenModes({ envFile, dataDir, dbPath, lockDataDir = true }: HardenPaths): void {
  tighten(envFile, 0o600, 'file');
  if (lockDataDir) tighten(dataDir, 0o700, 'dir');

  const dbName = basename(dbPath);
  try {
    for (const e of readdirSync(dataDir, { withFileTypes: true })) {
      // aiteam.db, -wal, -shm and the aiteam.db.bak-* backups.
      if (e.isFile() && e.name.startsWith(dbName)) tighten(join(dataDir, e.name), 0o600, 'file');
    }
  } catch (err) {
    console.warn(`[보안] 데이터 폴더를 읽지 못했어요 (${dataDir}): ${err instanceof Error ? err.message : String(err)}`);
  }

  tightenTree(join(dataDir, 'attachments'));
  tightenTree(join(dataDir, 'captures'));
}

/** Boot-time call: .env sits at the repo root, the data folder next to the DB. */
export function hardenDataModes(dbPath: string): void {
  const dataDir = dirname(dbPath);
  const ownDataDir = join(repoRoot, 'packages', 'server', 'data');
  hardenModes({ envFile: join(repoRoot, '.env'), dataDir, dbPath, lockDataDir: dataDir === ownDataDir });
}
