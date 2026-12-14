-- Runs: one row per pipeline run.
-- NOTE: 'paused' was added to the status CHECK in M7, current_stage in M8,
-- and 'cancelled' + last_pause_reason in M12. Existing databases from before
-- those changes get migrated in db/index.ts (SQLite can't ALTER a CHECK
-- constraint in place, though ADD COLUMN works fine for plain columns), so
-- this definition only matters for fresh installs — keep the two in sync if
-- this ever changes again.
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  preset TEXT NOT NULL,
  task TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'halted', 'paused', 'cancelled')),
  token_budget INTEGER NOT NULL,
  cost_budget_usd REAL NOT NULL,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  cost_used_usd REAL NOT NULL DEFAULT 0,
  -- M8: name of the stage in progress/next up; observability only — the
  -- actual stage-skip-on-resume decision is driven by existing artifacts.
  current_stage TEXT,
  -- 브랜치 push + PR 결과 (M11). 사람이 원클릭 머지할 때 쓴다.
  pr_number INTEGER,
  pr_url TEXT,
  pr_branch TEXT,
  -- M34: 사람이 실제로 반영한 시각. pr_number를 지우지 않고 따로 두는 이유는
  -- 반영한 뒤에도 PR 링크는 살아 있어야 하기 때문. 이게 없던 동안에는 머지해도
  -- "이대로 반영하기" 버튼이 새로고침마다 되살아났다.
  pr_merged_at TEXT,
  -- M12: why this run most recently paused/failed/was cancelled, for the
  -- dashboard — see shared/src/run.ts Run.lastPauseReason.
  last_pause_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Artifacts: plan/diff/review/test-result outputs produced by agents during a run.
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  type TEXT NOT NULL,
  produced_by TEXT NOT NULL,
  parent_ids TEXT NOT NULL DEFAULT '[]',
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_artifacts_run ON artifacts(run_id);

-- Ledger: per-model-call token/cost accounting for a run.
CREATE TABLE IF NOT EXISTS ledger (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  artifact_id TEXT,
  agent TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ledger_run ON ledger(run_id);

-- Memory: reserved for v0.2+. Table exists so future migrations don't need
-- to add it, but no read/write logic uses this table in v0.1.
CREATE TABLE IF NOT EXISTS memory (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Tasks: the M7 work queue. Each task pins its own workspace_path (unlike
-- M6, where every run shared the single config.workspacePath) so a queue can
-- mix work across different project directories. The scheduler
-- (scheduler/index.ts) picks the next 'pending'/'paused' task by priority
-- then insertion order and drives it through orchestrator/pipeline.ts.
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT,
  prompt TEXT NOT NULL,
  preset TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'paused', 'completed', 'needs-review', 'failed', 'cancelled')),
  run_id TEXT REFERENCES runs(id),
  -- Set when this task continues a finished one ("이어서 작업"); see M10.
  parent_task_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- Which coding agent runs it: 'claude' | 'codex' (M51).
  engine TEXT NOT NULL DEFAULT 'codex',
  -- M55: 1 = runs in its own git worktree so it can go beside other work in
  -- the same repo; worktree_path is where that worktree is, once it exists.
  isolated INTEGER NOT NULL DEFAULT 0,
  worktree_path TEXT,
  -- M55-④ 계획 먼저: 기획 단계가 끝나면 멈추고 오너 승인을 기다린다.
  -- hold_reason이 있는 paused 작업은 스케줄러가 절대 알아서 다시 시작하지 않는다.
  -- plan_note는 승인/수정 요청에 붙인 말로, 다음에 실제로 도는 단계의 프롬프트에 한 번만 들어간다.
  plan_first INTEGER NOT NULL DEFAULT 0,
  hold_reason TEXT,
  plan_note TEXT,
  -- M59 작업 판정: request는 오너가 이번에 새로 쓴 요청(이어서 작업은 prompt에
  -- 이전 맥락이 붙으므로 크기·담당·모델 판정은 이것만 본다, NULL = prompt 그대로),
  -- solo는 '혼자 빠르게'(담당 한 명만), precheck는 맡길 때 찾은 "팀이 못 하는 일"
  -- 경고 목록(JSON 배열, 없으면 NULL).
  request TEXT,
  solo INTEGER NOT NULL DEFAULT 0,
  precheck TEXT,
  -- M59-E 내 폴더에 반영: work_branch는 따로 작업 공간의 커밋이 쌓이는 가지
  -- (이어서 작업이면 아직 반영 안 된 앞 작업의 가지를 그대로 이어 쓴다),
  -- work_head는 이 작업이 끝났을 때 그 가지의 커밋(반영할 때 이것까지 합친다),
  -- isolated_reason은 오너가 고르지 않았는데 따로 작업 공간으로 간 이유
  -- ('dirty-folder' = 폴더에 저장 안 된 변경이 있었음, 'parent' = 앞 작업을 이어서).
  work_branch TEXT,
  work_head TEXT,
  isolated_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
-- findNextTask() runs on every scheduler tick (several times a tick) and is
-- "WHERE status IN (...) ORDER BY priority DESC, position ASC". Matching the
-- ORDER BY in the index lets SQLite return the first row without sorting.
CREATE INDEX IF NOT EXISTS idx_tasks_queue ON tasks(status, priority DESC, position ASC);
-- listTasksByWorkspace()/deleteTasksByWorkspace() on the delete-workspace and
-- concurrency paths, and the M12 scheduler's per-workspace exclusion.
CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks(workspace_path);
-- The merge route and the retry flow both look a task up by its run.
CREATE INDEX IF NOT EXISTS idx_tasks_run ON tasks(run_id);

-- Quota state: single-row (id='singleton') snapshot of the current Claude
-- Pro/Max rate-limit window and the scheduler's sleep state. See
-- db/quota.ts and scheduler/index.ts (M8).
CREATE TABLE IF NOT EXISTS quota_state (
  id TEXT PRIMARY KEY,
  window_tokens_used INTEGER NOT NULL DEFAULT 0,
  window_started_at TEXT,
  window_reset_at TEXT,
  sleeping INTEGER NOT NULL DEFAULT 0,
  sleep_until TEXT,
  last_rate_limit_at TEXT,
  active_task_id TEXT,
  active_run_id TEXT,
  -- Consecutive rate-limit hits with no usable resetsAt — drives the
  -- exponential-backoff fallback (see scheduler/index.ts).
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  -- M59 사용량 양보: how much of the plan window Claude last said is used
  -- (percent, the window's name, when it refills, when we heard), and when an
  -- Opus build put to sleep near the window's end may start. All NULL until
  -- Claude sends a reading. Older databases get these from
  -- migrateQuotaAddUsageReading (db/index.ts).
  usage_pct REAL,
  usage_window TEXT,
  usage_resets_at TEXT,
  usage_seen_at TEXT,
  window_end_hold_until TEXT
);

-- Improvement backlog: things the CEO (or a review) flagged as worth doing
-- later. Kept separate from `tasks` on purpose — a backlog item is a
-- suggestion, and only becomes a task when the owner promotes it. Added in
-- M10; CREATE TABLE IF NOT EXISTS is applied on every boot, so existing
-- databases pick it up without a migration.
CREATE TABLE IF NOT EXISTS backlog (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  -- Where it came from, so the owner can trace a suggestion back.
  source TEXT NOT NULL,
  run_id TEXT REFERENCES runs(id),
  workspace_path TEXT NOT NULL,
  -- 'open' until promoted to a task ('queued') or dismissed.
  status TEXT NOT NULL CHECK (status IN ('open', 'queued', 'dismissed')),
  task_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_backlog_status ON backlog(status);

-- M55 ③: what the agents touched while a run was going — one row per tool call
-- (read a file, edit one, run a command, search), shown live on the dashboard.
-- No FOREIGN KEY on purpose: it is an observability log, so it must never be
-- the reason a stage fails, and it must survive the `runs` table rebuilds the
-- migrations in db/index.ts do. db/activity.ts keeps it to ~500 rows per run.
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  role TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_activity_run ON activity(run_id);

-- M55 ③: notes the owner adds to a run while it is going. A note is handed to
-- the next stage that starts (consumed_stage says which). M59: while a Claude
-- stage is running, it goes straight into that stage's session instead
-- (consumed_live = 1). Same reasoning as above for having no FOREIGN KEY.
-- consumed_live is added to older databases by db/index.ts.
CREATE TABLE IF NOT EXISTS steer_notes (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  consumed_at TEXT,
  consumed_stage TEXT,
  consumed_live INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_steer_notes_run ON steer_notes(run_id);

-- M59 질문 카드(ask_owner): Claude 팀원이 단계 도중에 사장님께 묻는 질문. 정한 시간
-- (기본 5분) 안에 답이 없으면 default_answer로 진행하고 status = 'assumed'(가정)로
-- 남는다. 'cancelled' = 단계가 끝나거나 멈춰서 물음을 거둔 것. options는 JSON 배열.
-- run_id에 FK를 걸지 않은 이유는 위 steer_notes와 같다.
CREATE TABLE IF NOT EXISTS owner_questions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT,
  stage TEXT NOT NULL,
  role TEXT NOT NULL,
  question TEXT NOT NULL,
  options TEXT NOT NULL DEFAULT '[]',
  default_answer TEXT NOT NULL,
  why TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'assumed', 'cancelled')),
  answer TEXT,
  created_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_owner_questions_run ON owner_questions(run_id);
CREATE INDEX IF NOT EXISTS idx_owner_questions_status ON owner_questions(status);

-- M55-⑦ 단계 기록: 단계별 시작/끝 시각과, 단계가 작업 폴더에 남긴 git 커밋.
-- 되돌리기(롤백)가 어떤 커밋을 되돌려야 하는지 추측하지 않도록 파이프라인이
-- 커밋할 때마다 적어 둔다. run_id에 FK를 걸지 않은 건 runs 테이블을 다시 만드는
-- 옛 마이그레이션이 FK를 잘못 건드린 전력이 있어서다.
CREATE TABLE IF NOT EXISTS stage_times (
  run_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  PRIMARY KEY (run_id, stage)
);

CREATE TABLE IF NOT EXISTS run_commits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  sha TEXT NOT NULL,
  subject TEXT NOT NULL,
  -- 'stage' = 단계를 끝내며 남긴 커밋, 'wip' = 중간에 멈추며 보존한 커밋.
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_run_commits_run ON run_commits(run_id, id);

-- M56 ⑨ 폴더별 준비 설정: 오너가 폴더마다 정해 두는 준비 명령, 테스트 명령,
-- 규칙, 미리보기(⑥ 화면 캡처용). 빈 문자열 = 설정 안 함.
CREATE TABLE IF NOT EXISTS workspace_settings (
  workspace_path TEXT PRIMARY KEY,
  setup_command TEXT NOT NULL DEFAULT '',
  test_command TEXT NOT NULL DEFAULT '',
  rules TEXT NOT NULL DEFAULT '',
  preview_command TEXT NOT NULL DEFAULT '',
  preview_url TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

-- M59 사용량 양보: the owner's hours and threshold, one JSON row (shared/src/usage-yield.ts).
CREATE TABLE IF NOT EXISTS usage_yield_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- M59 테스트 관문: 서버가 작업 폴더에서 직접 돌린 테스트. kind = 'baseline'(팀이
-- 손대기 전) | 'check'(코드 단계가 끝난 뒤). status = passed | failed | timeout |
-- error(돌릴 수 없음) | none(테스트 명령 없음). source = settings | package.json |
-- pytest. 출력은 끝부분 몇천 자만 둔다. head_sha = 테스트가 돈 커밋.
-- M62: subject = 'test' | 'typecheck'(폴더의 typecheck 스크립트). 둘은 따로 비교한다.
CREATE TABLE IF NOT EXISTS test_gate_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  command TEXT NOT NULL,
  source TEXT,
  status TEXT NOT NULL,
  exit_code INTEGER,
  duration_ms INTEGER NOT NULL,
  output_tail TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  created_at TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT 'test'
);

CREATE INDEX IF NOT EXISTS idx_test_gate_runs_run ON test_gate_runs(run_id, id);

-- M59 인수인계: 이번 작업이 시작된 커밋(작업 전 기존 변경을 따로 저장한 바로 뒤).
-- 리뷰 단계에 "이번 작업 전체 = base..HEAD"를 넘길 때 쓴다 — HEAD~1은 마지막
-- 단계(예: QA의 테스트 커밋) 하나만 보여 준다. 처음 적힌 값이 계속 간다.
CREATE TABLE IF NOT EXISTS run_bases (
  run_id TEXT PRIMARY KEY,
  base_sha TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 실행을 시작할 때(팀원이 손대기 전) 작업 폴더의 GitHub 저장소(owner/repo).
-- 올릴 때 origin이 이와 다르면 올리지 않는다.
CREATE TABLE IF NOT EXISTS run_origins (
  run_id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- M59 끊긴 단계 이어 하기: 단계가 사용량 한도·연결 끊김·오류 등으로 중간에
-- 멈추면, 그때 남긴 [wip] 커밋(없으면 NULL)·바뀐 파일·보고 끝부분을 적어 두고 같은
-- 단계가 다시 시작할 때 "여기까지 했어요"로 넘긴다. base_sha = 멈춘 시도가 시작한
-- 커밋(이어서 끝낸 단계의 변경 기록이 처음부터 잡히게). consumed_at = 이어서 끝낸 시각.
CREATE TABLE IF NOT EXISTS stage_resume_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  produces TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  wip_sha TEXT,
  files_json TEXT NOT NULL,
  report_tail TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  consumed_at TEXT,
  -- M60: 멈춘 Claude 세션의 id. 한도·연결 끊김으로 멈췄으면 다음 시도가 이 대화를 이어 연다.
  session_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_stage_resume_notes_run ON stage_resume_notes(run_id, stage, produces);

-- M59 사진 첨부: 작업에 붙인 사진(버그 화면, 원하는 디자인). 파일은 DB 옆
-- attachments/<task_id>/<idx>.<확장자>에 두고 — 주인의 작업 폴더(저장소)에는
-- 절대 넣지 않는다, 단계마다 git add -A를 하므로 — 여기엔 메타데이터만 둔다.
-- media_type은 서버가 파일 앞부분(매직 바이트)으로 확인한 형식. inherited_from =
-- 이어서 작업이 앞 작업에서 물려받은 사진이면 그 사진이 처음 붙은 작업 id.
-- 작업 행을 지우면 이 행과 파일도 함께 지운다(db/tasks.ts). FK를 걸지 않은 이유는
-- steer_notes와 같다 — 기록표가 작업 표 재구성 마이그레이션에 끌려가지 않게.
-- CREATE TABLE IF NOT EXISTS가 부팅마다 돌기 때문에 기존 DB도 따로 옮길 것 없이 생긴다.
CREATE TABLE IF NOT EXISTS task_attachments (
  task_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  media_type TEXT NOT NULL,
  file_name TEXT NOT NULL,
  name TEXT,
  bytes INTEGER NOT NULL,
  inherited_from TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, idx)
);

-- M59 놀 때 폴더 건강검진: 큐가 비었을 때 서버가 폴더 하나씩 직접 돌린 테스트(와
-- package.json에 있으면 typecheck)의 마지막 결과. 폴더마다 한 줄. status = passed |
-- broken | error(아무것도 못 돌림) | none(돌릴 게 없음). checks_json = 종류별 결과
-- (명령·결과·종료 코드·걸린 시간·출력 끝부분). note = "검사하면서 파일이 바뀌었어요" 같은
-- 덧붙임. filed_json = 종류별로 올린 할 일 제안 id — 오너가 "안 할래요" 한 실패를
-- 다시 올리지 않으려고 둔다. 취소된 검사는 적지 않는다. 새 표라 CREATE TABLE IF NOT
-- EXISTS만으로 기존 DB에도 생긴다.
CREATE TABLE IF NOT EXISTS folder_health (
  workspace_path TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  checks_json TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  filed_json TEXT NOT NULL DEFAULT '{}',
  checked_at TEXT NOT NULL
);

-- M60 공부에 쓴 양: 놀 때 공부(study/index.ts)는 작업이 아니라 runs에 줄이 없어서
-- ledger(run_id NOT NULL)에 적을 수 없다. 그래서 같은 칸을 가진 따로 된 표에 한
-- 세션당 한 줄. 사용량 창에는 전처럼 바로 더해지고, 이 표는 "지금까지 공부에 얼마나
-- 썼나"를 나중에 볼 수 있게 남긴다(GET /api/trends의 usage). 새 표라 CREATE TABLE IF
-- NOT EXISTS만으로 기존 DB에도 생긴다.
CREATE TABLE IF NOT EXISTS study_usage (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL,
  created_at TEXT NOT NULL
);

-- M61 다시 시도는 이어서: 반려된 작업(봐주세요)에서 오너가 다시 시도를 누르면, 실행당
-- 1회로 묶인 재작업(rework)·테스트 고치기(test-fix)를 한 번 더 허락한다. 예전에는 이전
-- 재작업 결과물을 지워서 상한을 풀었다 — 그러면 그 재작업을 처음부터 다시 했고, 화면의
-- 바뀐 코드에서도 사라졌다. 이제 결과물은 그대로 두고 여기에 "한 번 더"를 적는다.
-- produces = 'rework' | 'test-fix' | (M62) 'fix' | 'review' | 'security-review' | 'test-result'. used_at = 그 기회로 돈 단계가 끝난 시각(끝나기 전에
-- 멈추면 열린 채로 남아 다음 재개가 이어서 쓴다). 되돌리기는 열린 것을 닫는다.
-- 새 표라 CREATE TABLE IF NOT EXISTS만으로 기존 DB에도 생긴다.
CREATE TABLE IF NOT EXISTS run_retry_passes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  produces TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_run_retry_passes_run ON run_retry_passes(run_id, produces);

-- M62 검증 기록: 실행이 끝날 때 "무엇을 확인하고 끝냈는지"(shared/src/verification.ts)를 실행마다
-- 한 줄. json = RunVerification, retry_json = '다시 시도'가 다시 돌려야 하는 단계 종류(RetryPassKind).
-- 다시 돌기 시작하거나 되돌리면 지운다. 새 표라 CREATE TABLE IF NOT EXISTS만으로 기존 DB에도 생긴다.
CREATE TABLE IF NOT EXISTS run_verifications (
  run_id TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  retry_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
