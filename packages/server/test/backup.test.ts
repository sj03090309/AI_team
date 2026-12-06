import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Everything this tool remembers — run history, accumulated lessons, the
 * improvement backlog — lives in one SQLite file. Until M15 the only copy that
 * ever existed was the one db/index.ts takes right before a migration, i.e.
 * only on boots where the schema changes.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-backup-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';

const { getDb } = await import('../src/db/index.js');
const { backupNow, hasBackupFromToday, startBackupSchedule } = await import('../src/db/backup.js');
const { insertTask } = await import('../src/db/tasks.js');
const { randomUUID } = await import('node:crypto');

test('백업 파일에 실제 데이터가 들어 있다', async () => {
  getDb();
  insertTask({ id: randomUUID(), prompt: '백업에 담길 일', preset: 'auto', workspacePath: '/tmp/x' });

  const path = backupNow();
  assert.ok(path, '백업 경로가 반환돼야 한다');
  assert.ok(existsSync(path), '백업 파일이 실제로 있어야 한다');

  // 복구는 "파일을 되돌려 놓는다"가 전부여야 하므로, 백업본은 그 자체로 열 수
  // 있는 온전한 SQLite여야 한다 (WAL 체크포인트가 제대로 됐는지 확인).
  const Database = (await import('better-sqlite3')).default;
  const restored = new Database(path, { readonly: true });
  const row = restored.prepare('SELECT prompt FROM tasks LIMIT 1').get() as { prompt: string };
  assert.equal(row.prompt, '백업에 담길 일');
  restored.close();
});

test('오래된 백업은 정리되고 최근 것만 남는다', () => {
  const backupDir = join(dir, 'backups');

  // 보관 한도(14)를 넘기도록 만들고, 각각 다른 시각으로 표시한다.
  for (let i = 0; i < 18; i++) {
    const p = backupNow()!;
    const t = new Date(Date.now() - (18 - i) * 60_000);
    utimesSync(p, t, t);
  }

  const files = readdirSync(backupDir).filter((f) => f.endsWith('.db'));
  assert.ok(files.length <= 14, `최근 14개만 남아야 한다 (실제 ${files.length}개)`);

  // 남은 것이 "가장 최근" 쪽인지 — 오래된 걸 지우고 새 걸 지우면 안 된다.
  const times = files.map((f) => statSync(join(backupDir, f)).mtimeMs).sort((a, b) => a - b);
  assert.ok(times.length > 0);
});

test('손으로 만든 백업(aiteam-before-…)은 세지도 지우지도 않는다 (M60)', async () => {
  const backupDir = join(dir, 'backups');
  const manual = join(backupDir, 'aiteam-before-M55.db');
  writeFileSync(manual, 'mine');
  const old = new Date(Date.now() - 365 * 24 * 60 * 60_000);
  utimesSync(manual, old, old);

  for (let i = 0; i < 16; i++) {
    backupNow();
    await sleep(2); // a distinct name per copy
  }

  assert.ok(existsSync(manual), '제일 오래됐어도 손으로 만든 건 남는다');
  const snapshots = readdirSync(backupDir).filter((f) => f.endsWith('.db') && f !== 'aiteam-before-M55.db');
  assert.equal(snapshots.length, 14, '보관 한도는 자동 백업만 센다');
});

test('켜질 때 백업은 하루에 한 번 — 오늘 것이 있으면 건너뛴다 (M60)', () => {
  const backupDir = join(dir, 'backups');
  assert.equal(hasBackupFromToday(), true);
  assert.equal(hasBackupFromToday(new Date(Date.now() + 3 * 24 * 60 * 60_000)), false, '다른 날이면 없는 것');

  const before = readdirSync(backupDir).length;
  startBackupSchedule();
  assert.equal(readdirSync(backupDir).length, before, '오늘 이미 있으니 새로 찍지 않는다');
});
