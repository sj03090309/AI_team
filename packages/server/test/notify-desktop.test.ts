import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 진짜 알림은 띄우지 않는다: PATH 맨 앞에 가짜 `osascript`를 두고, 그 가짜가
 * 받은 인자(-e 다음의 AppleScript)를 파일에 적게 한다. notifyDesktop은
 * execFile('osascript', ...)로 PATH를 따라 찾으므로 소스를 건드릴 필요가 없다.
 */
const isMac = platform() === 'darwin';
const dir = mkdtempSync(join(tmpdir(), 'aiteam-notify-'));
const fakeBin = join(dir, 'bin');
const capture = join(dir, 'captured.txt');

execFileSync('mkdir', ['-p', fakeBin]);
writeFileSync(
  join(fakeBin, 'osascript'),
  // 두 번째 인자가 스크립트 본문. FAIL 파일이 있으면 실패를 흉내낸다.
  `#!/bin/sh\nprintf '%s' "$2" > "${capture}"\n[ -f "${join(dir, 'FAIL')}" ] && exit 3\nexit 0\n`,
);
chmodSync(join(fakeBin, 'osascript'), 0o755);
process.env.PATH = `${fakeBin}:${process.env.PATH}`;
delete process.env.AITEAM_DESKTOP_NOTIFICATIONS;

const { notifyDesktop } = await import('../src/notify/desktop.js');

/** 알림은 fire-and-forget이라, 가짜 osascript가 다 쓸 때까지 기다린다. */
async function waitForCapture(): Promise<string> {
  for (let i = 0; i < 100; i++) {
    if (existsSync(capture)) {
      const text = readFileSync(capture, 'utf8');
      if (text) return text;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('osascript가 불리지 않았다');
}

function reset(): void {
  rmSync(capture, { force: true });
  rmSync(join(dir, 'FAIL'), { force: true });
}

test('제목은 subtitle, 본문은 notification 문자열로 넘긴다', { skip: !isMac }, async () => {
  reset();
  notifyDesktop('작업 끝남', '로그인 화면 고침');
  const script = await waitForCapture();
  assert.equal(
    script,
    'display notification "로그인 화면 고침" with title "나의 AI 개발팀" subtitle "작업 끝남"',
  );
});

test('sound=true면 소리 이름을 붙인다', { skip: !isMac }, async () => {
  reset();
  notifyDesktop('실패', '단계가 멈췄어요', true);
  assert.match(await waitForCapture(), / sound name "Submarine"$/);
});

test('따옴표·역슬래시·줄바꿈은 AppleScript 문자열 밖으로 새지 않는다', { skip: !isMac }, async () => {
  reset();
  const evil = 'a\\" & (do shell script "touch /tmp/pwned") & "\nline2';
  notifyDesktop(evil, evil);
  const script = await waitForCapture();
  // 역슬래시 먼저 두 배, 그다음 따옴표 이스케이프, 줄바꿈은 공백으로.
  const escaped = 'a\\\\\\" & (do shell script \\"touch /tmp/pwned\\") & \\" line2';
  assert.equal(
    script,
    `display notification "${escaped}" with title "나의 AI 개발팀" subtitle "${escaped}"`,
  );
  // 실행하지 않고 컴파일만 해서, 문자열 리터럴을 비웠을 때 남는 뼈대가
  // `display notification "" with title "" subtitle ""` 뿐인지 본다. 새어 나왔다면
  // `& (do shell script "") & ""` 같은 조각이 뼈대에 남는다.
  assert.equal(appleScriptSkeleton(script), 'display notification "" with title "" subtitle ""');
});

function appleScriptSkeleton(script: string): string {
  const out = join(dir, 'check.scpt');
  execFileSync('/usr/bin/osacompile', ['-o', out, '-e', script]);
  const decompiled = execFileSync('/usr/bin/osadecompile', [out], { encoding: 'utf8' });
  return decompiled.replace(/"(?:[^"\\]|\\.)*"/g, '""').trim();
}

test('(검사 자체 확인) 이스케이프가 없으면 뼈대 검사가 잡아낸다', { skip: !isMac }, () => {
  const broken = 'display notification "a" & (do shell script "true") & "" with title "t" subtitle "s"';
  assert.notEqual(appleScriptSkeleton(broken), 'display notification "" with title "" subtitle ""');
});

test('긴 글은 200자로 자른다', { skip: !isMac }, async () => {
  reset();
  notifyDesktop('t', 'x'.repeat(500));
  const script = await waitForCapture();
  assert.equal(script.match(/display notification "(x*)"/)?.[1].length, 200);
});

test('osascript가 실패해도 던지지 않고 경고만 남긴다', { skip: !isMac }, async () => {
  reset();
  writeFileSync(join(dir, 'FAIL'), '');
  const warn = mock.method(console, 'warn', () => {});
  try {
    assert.doesNotThrow(() => notifyDesktop('t', 'm'));
    await waitForCapture();
    for (let i = 0; i < 100 && warn.mock.callCount() === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0].arguments[0]), /데스크톱 알림 실패/);
  } finally {
    warn.mock.restore();
  }
});

test('AITEAM_DESKTOP_NOTIFICATIONS=0이면 아무것도 부르지 않는다', { skip: !isMac }, async () => {
  reset();
  process.env.AITEAM_DESKTOP_NOTIFICATIONS = '0';
  try {
    // 설정은 모듈을 읽을 때 정해지므로 새 인스턴스로 다시 읽는다.
    const off = await import('../src/notify/desktop.js?off');
    off.notifyDesktop('t', 'm');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(existsSync(capture), false);
  } finally {
    delete process.env.AITEAM_DESKTOP_NOTIFICATIONS;
  }
});
