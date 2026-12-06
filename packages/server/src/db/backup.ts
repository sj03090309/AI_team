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
/**
 * The copies this file writes: `aiteam-<ISO time with : and . as ->.db`. Only
 * these count toward KEEP and get pruned — a copy the owner made by hand next
 * to them (`aiteam-before-M55.db`) is theirs, not a rolling snapshot (M60).
 */
const SNAPSHOT_NAME = /^aiteam-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.db$/;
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

/** When a snapshot was taken, from its name, or null for a file that is not one. */
function snapshotTime(name: string): Date | null {
  const m = SNAPSHOT_NAME.exec(name);
  if (!m) return null;
  const at = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
  return Number.isNaN(at.getTime()) ? null : at;
}

const sameLocalDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/**
 * Whether a snapshot was already taken today, by this computer's calendar
 * (M60). The boot copy is skipped then: launchd restarts the server whenever
 * it dies and every deploy restarts it, and when each restart took a copy, a
 * few busy days of restarts pushed two weeks of daily history out of KEEP.
 */
export function hasBackupFromToday(now = new Date()): boolean {
  const dir = backupDir();
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((f) => {
    const at = snapshotTime(f);
    return at != null && sameLocalDay(at, now);
  });
}

function pruneOldBackups(dir: string): void {
  const files = readdirSync(dir)
    .filter((f) => snapshotTime(f) != null)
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
 * working" is exactly what a boot-time copy captures — once a day (M60): a
 * second restart the same day keeps the copy it already has.
 */
export function startBackupSchedule(): void {
  if (timer) return;

  try {
    if (hasBackupFromToday()) {
      console.log('[db] 오늘 백업이 이미 있어서 이번 켜짐에는 건너뛰어요');
    } else {
      const first = backupNow();
      if (first) console.log(`[db] 백업 저장: ${basename(first)} (최근 ${KEEP}개 보관)`);
    }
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
