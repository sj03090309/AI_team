import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * hardenModes() takes its paths as arguments, so these run on a fake .env /
 * data folder under a temp dir — never the real ones. No config import needed.
 */
const { hardenModes } = await import('../src/security/file-modes.js');

const mode = (p: string) => lstatSync(p).mode & 0o777;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'aiteam-modes-'));
  const dataDir = join(root, 'data');
  mkdirSync(join(dataDir, 'attachments', 't1'), { recursive: true });
  mkdirSync(join(dataDir, 'captures'), { recursive: true });
  mkdirSync(join(dataDir, 'backups'), { recursive: true });
  const envFile = join(root, '.env');
  const dbPath = join(dataDir, 'aiteam.db');
  const files = {
    env: envFile,
    db: dbPath,
    wal: `${dbPath}-wal`,
    shm: `${dbPath}-shm`,
    bak: `${dbPath}.bak-2026-12-14T01-41-07-104Z`,
    att: join(dataDir, 'attachments', 't1', 'photo.png'),
    cap: join(dataDir, 'captures', 'shot.png'),
    other: join(dataDir, 'notes.txt'),
  };
  for (const f of Object.values(files)) {
    writeFileSync(f, 'x');
    chmodSync(f, 0o644);
  }
  for (const d of [dataDir, join(dataDir, 'attachments'), join(dataDir, 'attachments', 't1'), join(dataDir, 'captures')]) {
    chmodSync(d, 0o755);
  }
  return { root, dataDir, envFile, dbPath, files };
}

test('.env·DB 계열·첨부·캡처 파일은 600, 데이터·첨부·캡처 폴더는 700이 된다', () => {
  const { root, dataDir, envFile, dbPath, files } = fixture();
  hardenModes({ envFile, dataDir, dbPath });
  for (const k of ['env', 'db', 'wal', 'shm', 'bak', 'att', 'cap'] as const) {
    assert.equal(mode(files[k]), 0o600, k);
  }
  for (const d of [dataDir, join(dataDir, 'attachments'), join(dataDir, 'attachments', 't1'), join(dataDir, 'captures')]) {
    assert.equal(mode(d), 0o700, d);
  }
  // Not part of the DB family or the two media folders: left alone.
  assert.equal(mode(files.other), 0o644);
  assert.equal(mode(join(dataDir, 'backups')), 0o755);
  rmSync(root, { recursive: true, force: true });
});

test('.env나 attachments 폴더가 없어도 던지지 않는다', () => {
  const root = mkdtempSync(join(tmpdir(), 'aiteam-modes-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, 'aiteam.db'), 'x');
  assert.doesNotThrow(() =>
    hardenModes({ envFile: join(root, '.env'), dataDir, dbPath: join(dataDir, 'aiteam.db') }),
  );
  assert.equal(mode(join(dataDir, 'aiteam.db')), 0o600);
  rmSync(root, { recursive: true, force: true });
});

test('데이터 폴더 자체가 없어도 던지지 않는다', () => {
  const root = mkdtempSync(join(tmpdir(), 'aiteam-modes-'));
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    assert.doesNotThrow(() =>
      hardenModes({
        envFile: join(root, '.env'),
        dataDir: join(root, 'nope'),
        dbPath: join(root, 'nope', 'aiteam.db'),
      }),
    );
  } finally {
    console.warn = origWarn;
    rmSync(root, { recursive: true, force: true });
  }
});

test('심볼릭 링크는 따라가지 않는다 (가리키는 대상의 권한이 바뀌지 않는다)', () => {
  const { root, dataDir, envFile, dbPath } = fixture();
  const outside = join(root, 'outside.txt');
  writeFileSync(outside, 'secret');
  chmodSync(outside, 0o644);
  const outsideDir = join(root, 'outside-dir');
  mkdirSync(outsideDir);
  chmodSync(outsideDir, 0o755);

  symlinkSync(outside, join(dataDir, 'aiteam.db.bak-link'));
  symlinkSync(outside, join(dataDir, 'captures', 'link.png'));
  symlinkSync(outsideDir, join(dataDir, 'attachments', 'dirlink'));

  hardenModes({ envFile, dataDir, dbPath });

  assert.equal(mode(outside), 0o644);
  assert.equal(mode(outsideDir), 0o755);
  rmSync(root, { recursive: true, force: true });
});

test('.env 자체가 심볼릭 링크여도 대상은 그대로다', () => {
  const { root, dataDir, dbPath } = fixture();
  const real = join(root, 'real.env');
  writeFileSync(real, 'TOKEN=x');
  chmodSync(real, 0o644);
  const link = join(root, 'linked.env');
  symlinkSync(real, link);
  hardenModes({ envFile: link, dataDir, dbPath });
  assert.equal(mode(real), 0o644);
  rmSync(root, { recursive: true, force: true });
});

test('lockDataDir=false: 공용 폴더는 그대로 두고 DB 파일만 잠근다', () => {
  const { root, dataDir, files } = fixture();
  try {
    hardenModes({ envFile: files.env, dataDir, dbPath: files.db, lockDataDir: false });
    assert.equal(mode(dataDir), 0o755);
    assert.equal(mode(files.db), 0o600);
    assert.equal(mode(files.bak), 0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
