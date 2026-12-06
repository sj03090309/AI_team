#!/usr/bin/env node
//
// 서비스가 쓰는 것만 빌드한다 (`aiteam restart`, `pnpm start`, install-service.sh).
//
// 서비스는 서버를 소스에서 바로(tsx) 돌리고, 화면은 packages/web/dist를 내보낸다.
// 그래서 필요한 건 두 가지뿐이다:
//   1. shared 빌드 — 서버와 화면이 packages/shared/dist를 가져다 쓴다.
//   2. 화면 번들(vite build) — 입력이 지난번 성공한 빌드와 같으면 건너뛴다.
//
// `pnpm build`(= pnpm -r build)는 타입 검사(tsc)까지 다시 돌리는데, 그건 push 전
// 점검(pnpm typecheck)이 이미 한다. 여기선 빼서 재시작을 빠르게 한다.
//
// 하나라도 실패하면 0이 아닌 코드로 끝난다 — 호출하는 쪽은 그때 서버를 켜지 않는다.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WEB = join(ROOT, 'packages', 'web');
const DIST = join(WEB, 'dist');
// 빌드 전에 지우고 성공한 뒤에만 쓴다 → 빌드가 실패하면 다음 번엔 반드시 다시 빌드한다.
const STAMP = join(DIST, '.aiteam-build-hash');

/** 화면 번들 결과를 바꿀 수 있는 것들. 폴더는 안의 파일 전부. */
const INPUTS = [
  'pnpm-lock.yaml',
  'tsconfig.base.json',
  'scripts/build-service.mjs',
  'packages/shared/src',
  'packages/shared/package.json',
  'packages/shared/tsconfig.json',
  'packages/web/src',
  'packages/web/public',
  'packages/web/index.html',
  'packages/web/package.json',
  'packages/web/tsconfig.json',
  'packages/web/vite.config.ts',
  'packages/web/tailwind.config.js',
  'packages/web/postcss.config.js',
];

function run(args, label) {
  console.log(`[build-service] ${label}`);
  const r = spawnSync('pnpm', args, { cwd: ROOT, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`[build-service] 실패: ${label} (종료 코드 ${r.status ?? r.signal})`);
    process.exit(r.status || 1);
  }
}

function filesUnder(p) {
  if (!existsSync(p)) return [];
  if (!statSync(p).isDirectory()) return [p];
  return readdirSync(p, { withFileTypes: true }).flatMap((e) =>
    e.name === 'node_modules' || e.name === '.DS_Store' ? [] : filesUnder(join(p, e.name)),
  );
}

function webInputHash() {
  const h = createHash('sha256');
  const files = INPUTS.flatMap((p) => filesUnder(join(ROOT, p)))
    .map((f) => relative(ROOT, f))
    .sort();
  for (const f of files) {
    h.update(`${f}\0`);
    h.update(readFileSync(join(ROOT, f)));
    h.update('\0');
  }
  // Vite는 VITE_로 시작하는 환경 변수와 packages/web/.env*를 번들에 넣는다.
  for (const f of readdirSync(WEB).filter((n) => n.startsWith('.env')).sort()) {
    h.update(`${f}\0`);
    h.update(readFileSync(join(WEB, f)));
  }
  for (const k of Object.keys(process.env).filter((k) => k.startsWith('VITE_')).sort()) {
    h.update(`${k}=${process.env[k]}\0`);
  }
  return h.digest('hex');
}

run(['--filter', '@aiteam/shared', 'build'], 'shared 빌드');

const hash = webInputHash();
const built = existsSync(join(DIST, 'index.html')) && existsSync(STAMP) && readFileSync(STAMP, 'utf-8').trim() === hash;
if (built) {
  console.log('[build-service] 화면 입력이 지난 빌드와 같아요 — 화면 빌드 건너뜀');
} else {
  rmSync(STAMP, { force: true });
  run(['--filter', '@aiteam/web', 'exec', 'vite', 'build'], '화면 빌드 (vite build)');
  writeFileSync(STAMP, `${hash}\n`);
}
console.log('[build-service] 완료');
