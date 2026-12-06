import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { matchScore, rankPalette, type PaletteItem } from '../src/components/term/paletteModel';
import { etaLabel } from '../src/components/term/statusModel';

const item = (id: string, label: string, over: Partial<PaletteItem> = {}): PaletteItem => ({
  id,
  kind: 'task',
  label,
  ...over,
});

describe('palette matching (M55)', () => {
  const items = [
    item('new', '새 작업', { kind: 'command' }),
    item('t1', '로그인 세션 만료 처리', { hint: 'stockmg · 대기 1번', keywords: '세션이 끊기면 다시 로그인' }),
    item('t2', '주문 내역 CSV 내보내기', { hint: 'stockmg · 진행 중' }),
    item('t3', '검색 색인 속도 개선', { hint: 'ContextOS · 멈춤' }),
    item('f1', 'ContextOS', { kind: 'folder' }),
  ];

  test('an empty query keeps the given order', () => {
    assert.deepEqual(rankPalette(items, '').map((i) => i.id), ['new', 't1', 't2', 't3', 'f1']);
    assert.deepEqual(rankPalette(items, '   ').length, 5);
  });

  test('a word inside the title finds it', () => {
    assert.deepEqual(rankPalette(items, '세션').map((i) => i.id), ['t1']);
  });

  test('case does not matter; the folder name in the hint finds the tasks in it', () => {
    assert.deepEqual(rankPalette(items, 'contextos').map((i) => i.id).sort(), ['f1', 't3']);
    assert.deepEqual(rankPalette(items, 'STOCKMG').map((i) => i.id), ['t1', 't2']);
  });

  test('every word has to match, in any order', () => {
    assert.deepEqual(rankPalette(items, 'csv 주문').map((i) => i.id), ['t2']);
    assert.deepEqual(rankPalette(items, 'csv 세션'), []);
  });

  test('letters in order match a title, so a short form finds it', () => {
    assert.deepEqual(rankPalette(items, '색속개').map((i) => i.id), ['t3']);
  });

  test('letters scattered across a long title do not match', () => {
    const long = [item('x', '가나다라마바사아자차카타파하 그리고 아주 긴 이야기 끝에 나')];
    assert.deepEqual(rankPalette(long, '가나'), long);
    assert.deepEqual(rankPalette(long, '가나'), long);
    assert.deepEqual(rankPalette(long, '가끝'), []);
  });

  test('keywords only match as plain text — a prompt is not fuzzy-searched', () => {
    assert.deepEqual(rankPalette(items, '끊기면').map((i) => i.id), ['t1']);
    assert.deepEqual(rankPalette(items, '끊면'), []);
  });

  test('a title hit beats a mention in the hint; earlier and tighter beats later', () => {
    const list = [
      item('hint', '다른 일', { hint: '로그인 폴더' }),
      item('late', '무언가 하다가 로그인'),
      item('early', '로그인 만들기'),
    ];
    assert.deepEqual(rankPalette(list, '로그인').map((i) => i.id), ['early', 'late', 'hint']);
  });

  test('limit caps the list; no match is an empty list', () => {
    const many = Array.from({ length: 50 }, (_, i) => item(`i${i}`, `작업 ${i}`));
    assert.equal(rankPalette(many, '작업', 10).length, 10);
    assert.equal(rankPalette(many, '없는말').length, 0);
    assert.equal(matchScore('', items[0]), 0);
    assert.equal(matchScore('zzz', items[0]), null);
  });
});

describe('etaLabel (M55)', () => {
  const now = new Date(2026, 11, 6, 22, 0).getTime();
  const iso = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi).toISOString();

  test('today shows the clock; tomorrow and later say the day', () => {
    assert.equal(etaLabel(iso(2026, 12, 6, 23, 40), now), '23:40');
    assert.equal(etaLabel(iso(2026, 12, 7, 3, 5), now), '내일 03:05');
    assert.equal(etaLabel(iso(2026, 12, 9, 3, 5), now), '12/9 03:05');
  });

  test('no estimate, an unreadable one, or one already past shows nothing', () => {
    assert.equal(etaLabel(null, now), null);
    assert.equal(etaLabel(undefined, now), null);
    assert.equal(etaLabel('soon', now), null);
    assert.equal(etaLabel(iso(2026, 12, 6, 21, 0), now), null);
  });
});
