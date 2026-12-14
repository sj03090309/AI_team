import {
  TEST_GATE_STATUSES,
  type GateSubject,
  type TestCommandSource,
  type TestGateKind,
  type TestGateRecord,
  type TestGateStatus,
} from '@aiteam/shared';
import { getDb } from './index.js';

/** M59: the server's own test runs for a run (see orchestrator/test-gate.ts); M62 adds type checks. */

interface Row {
  id: number;
  kind: string;
  command: string;
  source: string | null;
  status: string;
  exit_code: number | null;
  duration_ms: number;
  output_tail: string;
  head_sha: string;
  created_at: string;
  subject: string;
}

const SOURCES: ReadonlySet<string> = new Set<TestCommandSource>(['settings', 'package.json', 'pytest']);

function rowToRecord(r: Row): TestGateRecord {
  return {
    id: r.id,
    subject: r.subject === 'typecheck' ? 'typecheck' : 'test',
    kind: r.kind === 'baseline' ? 'baseline' : 'check',
    command: r.command,
    source: r.source && SOURCES.has(r.source) ? (r.source as TestCommandSource) : null,
    status: (TEST_GATE_STATUSES as readonly string[]).includes(r.status) ? (r.status as TestGateStatus) : 'error',
    exitCode: r.exit_code,
    durationMs: r.duration_ms,
    outputTail: r.output_tail,
    headSha: r.head_sha,
    createdAt: r.created_at,
  };
}

export interface NewTestGateRun {
  /** Defaults to 'test'. */
  subject?: GateSubject;
  kind: TestGateKind;
  command: string;
  source: TestCommandSource | null;
  status: TestGateStatus;
  exitCode: number | null;
  durationMs: number;
  outputTail: string;
  headSha: string;
}

export function insertTestGateRun(runId: string, run: NewTestGateRun): TestGateRecord {
  const info = getDb()
    .prepare(
      `INSERT INTO test_gate_runs
         (run_id, kind, command, source, status, exit_code, duration_ms, output_tail, head_sha, created_at, subject)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      runId,
      run.kind,
      run.command,
      run.source,
      run.status,
      run.exitCode,
      Math.max(0, Math.round(run.durationMs)),
      run.outputTail,
      run.headSha,
      new Date().toISOString(),
      run.subject ?? 'test',
    );
  const row = getDb().prepare('SELECT * FROM test_gate_runs WHERE id = ?').get(info.lastInsertRowid) as Row;
  return rowToRecord(row);
}

/** A run's server checks, oldest first — both subjects unless one is asked for. */
export function listTestGateRuns(runId: string, subject?: GateSubject): TestGateRecord[] {
  const rows = getDb()
    .prepare('SELECT * FROM test_gate_runs WHERE run_id = ? ORDER BY id ASC')
    .all(runId) as Row[];
  const records = rows.map(rowToRecord);
  return subject ? records.filter((r) => r.subject === subject) : records;
}
