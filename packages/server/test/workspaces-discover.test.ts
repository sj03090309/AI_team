import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 진짜 홈 폴더를 훑지 않도록 HOME을 임시 폴더로 바꾼다 (os.homedir()는 HOME을 따른다).
 * 결과는 30초 캐시되므로, 캐시를 비워야 하는 테스트는 모듈을 새로 읽는다.
 */
const home = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-discover-')));
const realHome = process.env.HOME;
process.env.HOME = home;
after(() => {
  process.env.HOME = realHome;
});

let fresh = 0;
async function discover() {
  const mod = await import(`../src/workspaces/discover.js?fresh=${fresh++}`);
  return mod.discoverWorkspaces as typeof import('../src/workspaces/discover.js').discoverWorkspaces;
}

/** `rel` 아래에 .git 폴더를 만들고 그 mtime을 정한다(최근 작업 순 정렬의 기준). */
function repo(rel: string, mtimeSec = 1_000_000): string {
  const path = join(home, rel);
  mkdirSync(join(path, '.git'), { recursive: true });
  utimesSync(join(path, '.git'), mtimeSec, mtimeSec);
  return path;
}

// 찾아야 하는 것
const topLevel = repo('app-top', 3_000_000);
const underDev = repo('dev/work/app-dev', 2_000_000);
const directDev = repo('dev/app-direct', 1_000_000);
// 찾으면 안 되는 것
repo('app-top/nested'); // 저장소 안의 저장소 — 저장소는 끝(잎)으로 본다
repo('loose/deep/app-too-deep'); // 홈 바로 아래 폴더는 한 단계만 본다
repo('dev/a/b/app-too-deep'); // 이름 있는 폴더도 두 단계까지만
repo('node_modules/pkg'); // 건너뛰는 폴더
repo('Library/thing');
repo('.hidden-repo'); // 점으로 시작하는 폴더
mkdirSync(join(home, 'dev'), { recursive: true });
writeFileSync(join(home, 'dev', 'notes.txt'), 'not a dir');

test('홈과 코드 폴더에서 git 저장소를 찾고, 최근 작업 순으로 정렬한다', async () => {
  const found = (await discover())();
  assert.deepEqual(
    found.map((w) => w.path),
    [topLevel, underDev, directDev],
  );
  assert.deepEqual(found[0], {
    path: topLevel,
    name: 'app-top',
    display: '~/app-top',
    lastActivity: 3_000_000_000,
  });
  assert.equal(found[1].display, '~/dev/work/app-dev');
});

test('30초 안에 다시 부르면 디스크를 다시 훑지 않는다', async () => {
  const discoverWorkspaces = await discover();
  const first = discoverWorkspaces();
  repo('app-new', 4_000_000);
  assert.equal(discoverWorkspaces(), first, '캐시된 같은 결과');
  // 새 인스턴스(캐시 없음)는 새 저장소를 맨 앞에서 본다.
  const again = (await discover())();
  assert.equal(again[0].name, 'app-new');
});

test('한 폴더에서는 최대 60개까지만 모은다', async () => {
  for (let i = 0; i < 65; i++) repo(`repos/r${String(i).padStart(2, '0')}`);
  const found = (await discover())();
  assert.equal(found.filter((w) => w.path.startsWith(join(home, 'repos'))).length, 60);
});

test('홈 폴더에 아무것도 없으면 빈 목록', async () => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), 'aiteam-discover-empty-')));
  try {
    assert.deepEqual((await discover())(), []);
  } finally {
    process.env.HOME = home;
  }
});

test('같은 폴더에 두 경로로 닿아도(대소문자 차이·심볼릭 링크) 한 번만 보여준다', async () => {
  const { symlinkSync } = await import('node:fs');
  // ~/code → ~/dev: 맥 기본 디스크에서 ~/Projects와 ~/projects가 같은 폴더인 것과 같은 모양
  symlinkSync(join(home, 'dev'), join(home, 'code'));
  const found = (await discover())();
  const real = found.map((w) => realpathSync(w.path));
  assert.equal(new Set(real).size, real.length);
  assert.ok(real.includes(underDev));
  assert.ok(real.includes(directDev));
});

test('맥처럼 대소문자를 안 가리는 디스크에서도 실제 이름 하나로만 보여준다', async () => {
  // 실제 폴더는 ~/Projects. 탐색 목록의 'projects'도 같은 폴더에 닿는다(대소문자 무시 디스크).
  const app = repo('Projects/case-app', 4_000_000);
  const found = (await discover())().filter((w) => w.name === 'case-app');
  assert.equal(found.length, 1);
  assert.equal(found[0].path, app);
  assert.equal(found[0].display, '~/Projects/case-app');
});
