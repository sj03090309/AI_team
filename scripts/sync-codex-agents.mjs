#!/usr/bin/env node
// .claude/agents/*.md 가 직원 설정의 유일한 원본이다.
// 이 스크립트는 같은 내용을 Codex CLI용 .codex/agents/*.toml 로 옮겨 적는다.
//
//   node scripts/sync-codex-agents.mjs          # .toml 다시 쓰기
//   node scripts/sync-codex-agents.mjs --check  # 어긋나 있으면 exit 1 (pre-push에서 사용)
//
// 서버(packages/server/src/agents/loader.ts)는 .md만 읽는다. .toml은 이 저장소에서
// Codex CLI를 손으로 돌릴 때 쓰는 사본이라, 손으로 고치지 말고 .md를 고친 뒤 이걸 돌린다.
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, '.claude/agents');
const outDir = join(root, '.codex/agents');
const check = process.argv.includes('--check');

// loader.ts 와 같은 규칙: 평평한 `key: value` frontmatter + 본문(trim).
function parseMarkdown(raw, file) {
  const m = raw.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) throw new Error(`${file}: frontmatter(---)가 없어요`);
  const fm = {};
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':');
    if (i === -1) continue;
    const key = line.slice(0, i).trim();
    if (key) fm[key] = line.slice(i + 1).trim();
  }
  if (!fm.name) throw new Error(`${file}: frontmatter에 name이 없어요`);
  return { name: fm.name, description: fm.description ?? '', body: m[2].trim() };
}

// TOML은 탭·줄바꿈 외의 제어 문자를 문자열에 그대로 둘 수 없다.
const escapeControl = (s, keepNewline) =>
  s.replace(/[\u0000-\u001f\u007f]/g, (c) =>
    c === '\t' || (keepNewline && c === '\n') ? c : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

// "..." 한 줄 문자열
const basic = (s) => `"${escapeControl(s.replace(/\\/g, '\\\\').replace(/"/g, '\\"'), false)}"`;

// """...""" 여러 줄 문자열: 역슬래시는 두 번, 따옴표 세 개가 연달아 나오면 셋째를 이스케이프.
const multiline = (s) => `"""\n${escapeControl(s.replace(/\\/g, '\\\\').replace(/"""/g, '""\\"'), true)}"""`;

function render({ name, description, body }) {
  return [
    `name = ${basic(name)}`,
    `description = ${basic(description)}`,
    `developer_instructions = ${multiline(body)}`,
    '',
  ].join('\n');
}

const sources = readdirSync(srcDir).filter((f) => f.endsWith('.md')).sort();
const wanted = new Map();
for (const file of sources) {
  const parsed = parseMarkdown(readFileSync(join(srcDir, file), 'utf8'), file);
  wanted.set(`${basename(file, '.md')}.toml`, render(parsed));
}

const existing = existsSync(outDir) ? readdirSync(outDir).filter((f) => f.endsWith('.toml')) : [];
const stale = existing.filter((f) => !wanted.has(f));
const outdated = [...wanted].filter(([f, text]) => {
  const path = join(outDir, f);
  return !existsSync(path) || readFileSync(path, 'utf8') !== text;
});

if (check) {
  if (outdated.length === 0 && stale.length === 0) process.exit(0);
  for (const [f] of outdated) console.error(`  어긋남: .codex/agents/${f}`);
  for (const f of stale) console.error(`  원본(.md) 없음: .codex/agents/${f}`);
  console.error('.claude/agents 와 .codex/agents 가 다릅니다. `node scripts/sync-codex-agents.mjs` 를 돌린 뒤 커밋하세요.');
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
for (const [f, text] of outdated) {
  writeFileSync(join(outDir, f), text);
  console.log(`썼음: .codex/agents/${f}`);
}
for (const f of stale) {
  unlinkSync(join(outDir, f));
  console.log(`지움(원본 없음): .codex/agents/${f}`);
}
if (outdated.length === 0 && stale.length === 0) console.log('.codex/agents 는 이미 최신입니다.');
