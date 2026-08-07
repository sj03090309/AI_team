import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * M39: 외래키 복구는 테이블 **목록**이 아니라 스키마를 봐야 한다.
 *
 * 복구 마이그레이션은 ('ledger', 'artifacts')를 이름으로 박아두고 있었다.
 * 쓰던 날에는 맞았고, 그 뒤로 조용히 틀렸다 — M10에서 backlog에
 * `run_id REFERENCES runs(id)`가 생겼고, 다음 번 runs 이름 변경이 그것도
 * 그림자 테이블로 돌려놨는데 복구는 그냥 지나쳤다.
 *
 * 실사용 중 발견: 아이디어 정찰이 매번 "no such table: main.runs_pre_m12"로
 * 실패하고 있었고 큐의 작업 하나가 같은 이유로 죽었다. 기존 테스트 두 개가
 * 이걸 못 잡은 이유는 둘 다 ledger/artifacts만 만들어놓고 검사했기 때문이다 —
 * 하드코딩된 목록을 하드코딩된 목록으로 검증한 셈이라 늘 통과했다.
 *
 * 그래서 이 테스트는 **복구 대상 목록에 이름이 없는 테이블**을 오염시킨다.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-fk-any-'));
const dbPath = join(dir, 'db.sqlite');
process.env.DB_PATH = dbPath;
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';

const raw = new Database(dbPath);
raw.exec(`
  CREATE TABLE runs (
    id TEXT PRIMARY KEY, preset TEXT NOT NULL, task TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','halted','paused','cancelled')),
    token_budget INTEGER NOT NULL, cost_budget_usd REAL NOT NULL,
    tokens_used INTEGER NOT NULL DEFAULT 0, cost_used_usd REAL NOT NULL DEFAULT 0,
    current_stage TEXT, pr_number INTEGER, pr_url TEXT, pr_branch TEXT,
    last_pause_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  -- 실제로 망가져 있던 그 테이블. 복구 함수의 이름 목록에는 없었다.
  CREATE TABLE backlog (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, detail TEXT NOT NULL,
    source TEXT NOT NULL, run_id TEXT REFERENCES "runs_pre_m12"(id),
    workspace_path TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'queued', 'dismissed')),
    task_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
`);
raw
  .prepare(
    "INSERT INTO runs (id, preset, task, status, token_budget, cost_budget_usd, created_at, updated_at) VALUES ('r1','feature-dev','t','completed',200000,0,'2026-01-01','2026-01-01')",
  )
  .run();
// 오염 이전부터 있던 행 — 복구가 데이터를 건드리면 안 된다.
raw.pragma('foreign_keys = OFF');
raw
  .prepare(
    "INSERT INTO backlog (id, title, detail, source, run_id, workspace_path, status, created_at, updated_at) VALUES ('b0','기존 제안','살아남아야 한다','ceo','r1','/tmp/x','open','2026-01-01','2026-01-01')",
  )
  .run();
raw.close();

const { getDb, closeDb } = await import('../src/db/index.js');
const db = getDb();

test('복구 목록에 이름이 없던 테이블도 부팅 시 함께 고쳐진다', () => {
  const sql = (
    db.prepare("SELECT sql FROM sqlite_master WHERE name = 'backlog'").get() as { sql: string }
  ).sql;
  assert.doesNotMatch(sql, /runs_pre_m/i, '사라진 테이블을 계속 가리키면 안 된다');
  assert.match(sql, /REFERENCES\s+runs\(/i, '진짜 runs를 가리켜야 한다');
});

test('복구 후 실제로 insert가 된다 (정찰이 여기서 매번 죽고 있었다)', () => {
  db.prepare(
    "INSERT INTO backlog (id, title, detail, source, run_id, workspace_path, status, created_at, updated_at) VALUES ('b1','정찰이 찾아온 것','내용','scout',NULL,'','open','2026-01-02','2026-01-02')",
  ).run();
  const n = (db.prepare('SELECT COUNT(*) AS n FROM backlog').get() as { n: number }).n;
  assert.equal(n, 2, '기존 행은 살아 있고 새 행도 들어가야 한다');
});

test('외래키 무결성 검사가 깨끗하다', () => {
  const problems = db.prepare('PRAGMA foreign_key_check').all();
  assert.deepEqual(problems, [], `외래키 위반이 남아 있으면 안 된다: ${JSON.stringify(problems)}`);
});

test('정리', () => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});
