import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { config } from '../config.js';
import { getDb } from './index.js';

/**
 * Rolling snapshots of the SQLite file.
 *
 * db/index.ts already snapshots right before a migration, but that is the only
 * copy that has ever existed — and it only happens on the boot where the
 * schema changes. Everything the tool knows lives in this one file: every
 * run's history, the accumulated lessons, the improvement backlog. A disk
 * problem or a stray `rm` takes all of it with no way back.
 *
 * Kept deliberately dumb: a plain file copy after a WAL checkpoint, into a
 * sibling `backups/` folder, oldest pruned past KEEP. No archive format, no
 * external tool — a backup you cannot restore by dragging a file is not much
 * of a backup for a personal tool.
 */

const KEEP = 14;
const PREFIX = 'aiteam-';
/** Once a day is plenty: the runs this records take hours, not seconds. */
const INTERVAL_MS = 24 * 60 * 60_000;

let timer: ReturnType<typeof setInterval> | undefined;

function backupDir(): string {
  return join(dirname(config.dbPath), 'backups');
}

/**
 * Writes one snapshot and prunes old ones. Returns the path written, or null
 * when there is no database file yet (first boot).
 */
export function backupNow(): string | null {
  // Open (and, on a fresh install, create + migrate) the database before
  // looking for its file: at boot this runs before anything has served a
  // request, so the file does not exist yet and an existsSync() check first
  // would silently skip the backup on every single start.
  const db = getDb();
  if (!existsSync(config.dbPath)) return null;

  const dir = backupDir();
  mkdirSync(dir, { recursive: true });

  // Fold the write-ahead log into the main file first, or the copy is a
  // database missing whatever has not been checkpointed yet.
  db.pragma('wal_checkpoint(TRUNCATE)');

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = join(dir, `${PREFIX}${stamp}.db`);
  copyFileSync(config.dbPath, target);

  pruneOldBackups(dir);
  return target;
}

function pruneOldBackups(dir: string): void {
  const files = readdirSync(dir)
    .filter((f) => f.startsWith(PREFIX) && f.endsWith('.db'))
    .map((f) => ({ f, at: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.at - a.at);

  for (const { f } of files.slice(KEEP)) {
    try {
      unlinkSync(join(dir, f));
    } catch {
      // A backup we failed to delete is harmless; never break boot over it.
    }
  }
}

/**
 * Snapshots at boot and then daily. Called once from the server entry point.
 *
 * The boot copy matters more than the schedule: this process is restarted by
 * launchd whenever it dies, so "the state as of the last time things were
 * working" is exactly what a boot-time copy captures.
 */
export function startBackupSchedule(): void {
  if (timer) return;

  try {
    const first = backupNow();
    if (first) console.log(`[db] 백업 저장: ${basename(first)} (최근 ${KEEP}개 보관)`);
  } catch (err) {
    console.warn(`[db] 백업 실패: ${err instanceof Error ? err.message : String(err)}`);
  }

  timer = setInterval(() => {
    try {
      backupNow();
    } catch (err) {
      console.warn(`[db] 백업 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, INTERVAL_MS);
  // Never hold the process open just to take a backup.
  timer.unref?.();
}
