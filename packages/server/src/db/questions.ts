import type { OwnerQuestion, OwnerQuestionStatus } from '@aiteam/shared';
import { getDb } from './index.js';

/**
 * M59 storage for ask_owner questions. The waiting itself lives in memory
 * (engine/ask-owner.ts) — a row only records what was asked and how it ended,
 * so the owner can read the assumptions back after the run.
 */

interface QuestionRow {
  id: string;
  run_id: string;
  task_id: string | null;
  stage: string;
  role: string;
  question: string;
  options: string;
  default_answer: string;
  why: string | null;
  status: OwnerQuestionStatus;
  answer: string | null;
  created_at: string;
  deadline_at: string;
  resolved_at: string | null;
}

function parseOptions(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function rowToQuestion(row: QuestionRow): OwnerQuestion {
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id,
    stage: row.stage,
    role: row.role,
    question: row.question,
    options: parseOptions(row.options),
    defaultAnswer: row.default_answer,
    why: row.why,
    status: row.status,
    answer: row.answer,
    createdAt: row.created_at,
    deadlineAt: row.deadline_at,
    resolvedAt: row.resolved_at,
  };
}

export interface NewQuestion {
  id: string;
  runId: string;
  taskId: string | null;
  stage: string;
  role: string;
  question: string;
  options: string[];
  defaultAnswer: string;
  why: string | null;
  createdAt: string;
  deadlineAt: string;
}

/** Records an open question. The caller has already cleaned the text. */
export function insertQuestion(q: NewQuestion): OwnerQuestion {
  getDb()
    .prepare(
      `INSERT INTO owner_questions
        (id, run_id, task_id, stage, role, question, options, default_answer, why, status, created_at, deadline_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    )
    .run(
      q.id,
      q.runId,
      q.taskId,
      q.stage,
      q.role,
      q.question,
      JSON.stringify(q.options),
      q.defaultAnswer,
      q.why,
      q.createdAt,
      q.deadlineAt,
    );
  return { ...q, status: 'open', answer: null, resolvedAt: null };
}

export function getQuestion(id: string): OwnerQuestion | undefined {
  const row = getDb().prepare('SELECT * FROM owner_questions WHERE id = ?').get(id) as QuestionRow | undefined;
  return row ? rowToQuestion(row) : undefined;
}

/** Everything a run asked, oldest first. */
export function listQuestionsByRun(runId: string): OwnerQuestion[] {
  const rows = getDb()
    .prepare('SELECT * FROM owner_questions WHERE run_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(runId) as QuestionRow[];
  return rows.map(rowToQuestion);
}

/** Rows still marked open, oldest first. Whether anyone still waits on them is the engine's call. */
export function listOpenQuestionRows(): OwnerQuestion[] {
  const rows = getDb()
    .prepare("SELECT * FROM owner_questions WHERE status = 'open' ORDER BY created_at ASC, rowid ASC")
    .all() as QuestionRow[];
  return rows.map(rowToQuestion);
}

/**
 * Closes an open question. Only an open row changes — check and write are one
 * statement, so an answer racing the timeout can never overwrite the other.
 * Returns the row as it now stands, or undefined when it was not open.
 */
export function resolveQuestion(
  id: string,
  status: Exclude<OwnerQuestionStatus, 'open'>,
  answer: string | null,
  at = new Date().toISOString(),
): OwnerQuestion | undefined {
  const info = getDb()
    .prepare("UPDATE owner_questions SET status = ?, answer = ?, resolved_at = ? WHERE id = ? AND status = 'open'")
    .run(status, answer, at, id);
  return info.changes === 1 ? getQuestion(id) : undefined;
}
