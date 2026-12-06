import { resolve } from 'node:path';
import {
  FOLDER_HEALTH_KINDS,
  TEST_GATE_STATUSES,
  type FolderHealthCheck,
  type FolderHealthKind,
  type FolderHealthStatus,
  type FolderHealthSummary,
  type TestGateStatus,
} from '@aiteam/shared';
import { getDb } from './index.js';

/** M59 놀 때 폴더 건강검진: each folder's last finished check (see health/index.ts). */

/** Backlog ids filed per kind — kept so a suggestion the owner turned down is not filed again. */
export type FiledSuggestions = Partial<Record<FolderHealthKind, string>>;

export interface FolderHealthRecord extends FolderHealthSummary {
  workspacePath: string;
  filed: FiledSuggestions;
}

interface Row {
  workspace_path: string;
  status: string;
  checks_json: string;
  head_sha: string;
  note: string;
  filed_json: string;
  checked_at: string;
}

const STATUSES: ReadonlySet<string> = new Set<FolderHealthStatus>(['passed', 'broken', 'error', 'none']);

/** One spelling per folder, like the folder settings. */
function keyOf(workspacePath: string): string {
  return resolve(workspacePath);
}

function parseChecks(raw: string): FolderHealthCheck[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((c): FolderHealthCheck[] => {
      if (!c || typeof c !== 'object') return [];
      const o = c as Record<string, unknown>;
      if (!(FOLDER_HEALTH_KINDS as readonly unknown[]).includes(o.kind)) return [];
      return [
        {
          kind: o.kind as FolderHealthKind,
          command: typeof o.command === 'string' ? o.command : '',
          status: (TEST_GATE_STATUSES as readonly unknown[]).includes(o.status) ? (o.status as TestGateStatus) : 'error',
          exitCode: typeof o.exitCode === 'number' ? o.exitCode : null,
          durationMs: typeof o.durationMs === 'number' ? o.durationMs : 0,
          outputTail: typeof o.outputTail === 'string' ? o.outputTail : '',
        },
      ];
    });
  } catch {
    return [];
  }
}

function parseFiled(raw: string): FiledSuggestions {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: FiledSuggestions = {};
    for (const kind of FOLDER_HEALTH_KINDS) {
      const id = (parsed as Record<string, unknown>)[kind];
      if (typeof id === 'string' && id) out[kind] = id;
    }
    return out;
  } catch {
    return {};
  }
}

function rowToRecord(r: Row): FolderHealthRecord {
  return {
    workspacePath: r.workspace_path,
    status: STATUSES.has(r.status) ? (r.status as FolderHealthStatus) : 'error',
    checkedAt: r.checked_at,
    headSha: r.head_sha,
    note: r.note,
    checks: parseChecks(r.checks_json),
    filed: parseFiled(r.filed_json),
  };
}

export function getFolderHealth(workspacePath: string): FolderHealthRecord | null {
  const row = getDb()
    .prepare('SELECT * FROM folder_health WHERE workspace_path = ?')
    .get(keyOf(workspacePath)) as Row | undefined;
  return row ? rowToRecord(row) : null;
}

/** What the dashboard is shown: the record without the server's bookkeeping. */
export function getFolderHealthSummary(workspacePath: string): FolderHealthSummary | null {
  const rec = getFolderHealth(workspacePath);
  if (!rec) return null;
  const { workspacePath: _path, filed: _filed, ...summary } = rec;
  return summary;
}

/** When each folder was last checked, keyed by its resolved path. */
export function lastHealthCheckTimes(): Map<string, string> {
  const rows = getDb().prepare('SELECT workspace_path, checked_at FROM folder_health').all() as Array<
    Pick<Row, 'workspace_path' | 'checked_at'>
  >;
  return new Map(rows.map((r) => [r.workspace_path, r.checked_at]));
}

/** Replaces the folder's last check. */
export function saveFolderHealth(workspacePath: string, rec: FolderHealthSummary, filed: FiledSuggestions): FolderHealthRecord {
  getDb()
    .prepare(
      `INSERT INTO folder_health (workspace_path, status, checks_json, head_sha, note, filed_json, checked_at)
       VALUES (@key, @status, @checks, @headSha, @note, @filed, @checkedAt)
       ON CONFLICT(workspace_path) DO UPDATE SET
         status = excluded.status,
         checks_json = excluded.checks_json,
         head_sha = excluded.head_sha,
         note = excluded.note,
         filed_json = excluded.filed_json,
         checked_at = excluded.checked_at`,
    )
    .run({
      key: keyOf(workspacePath),
      status: rec.status,
      checks: JSON.stringify(rec.checks),
      headSha: rec.headSha,
      note: rec.note,
      filed: JSON.stringify(filed),
      checkedAt: rec.checkedAt,
    });
  return getFolderHealth(workspacePath)!;
}
